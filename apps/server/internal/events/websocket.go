package events

import (
	"context"
	"encoding/json"
	"kamehouse/internal/util"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"github.com/rs/zerolog"
	"github.com/shirou/gopsutil/v4/process"
)

type WSEventManagerInterface interface {
	SendEvent(t string, payload interface{})
	SendEventTo(clientID string, t string, payload interface{}, noLog ...bool)
}

type (
	// WSEventManager holds the websocket connection instance.
	// It is attached to the App instance, so it is available to other handlers.
	WSEventManager struct {
		Conns  []*WSConn
		Logger *zerolog.Logger

		// ShutdownSignal is sent when the desktop sidecar monitor detects
		// a prolonged loss of WebSocket connections. The main goroutine should
		// listen on this channel and initiate graceful shutdown.
		ShutdownSignal chan struct{}

		// shutdownCtx is the context that signals application shutdown.
		// Used to gracefully stop background goroutines.
		shutdownCtx context.Context

		// hasHadConnection tracks if at least one WS connection was ever established.
		// Protected by connsMu.
		hasHadConnection bool

		// connsMu protects Conns and hasHadConnection.
		// Use RLock for reads, Lock for writes.
		connsMu   sync.RWMutex
		closed    bool
		closeOnce sync.Once

		dispatcher Dispatcher
	}

	// WSConn es una conexion registrada. Solo su escritor (writeLoop) escribe datos en Conn:
	// los envios encolan en outbound y vuelven sin esperar a la red.
	WSConn struct {
		ID      string
		Conn    *websocket.Conn
		writeMu sync.Mutex // serializa la escritura de datos con los pong de WritePong

		outbound    chan []byte   // mensajes pendientes, en orden de envio
		queuedBytes atomic.Int64  // bytes pendientes en outbound: acota la memoria por cliente
		done        chan struct{} // se cierra al retirar la conexion: detiene su escritor
		retireOnce  sync.Once
	}

	WSEventEnvelope struct {
		Type      string `json:"type"`
		Payload   any    `json:"payload"`
		Timestamp int64  `json:"timestamp"`
	}
)

const (
	// wsWriteTimeout limita cada escritura de datos: un cliente que no la acepta a tiempo se da
	// por muerto y se retira.
	wsWriteTimeout = 2 * time.Second
	// Lo pendiente por cliente se acota en mensajes y en bytes. Si se llena, el mensaje se
	// descarta solo para ese cliente: el emisor nunca espera a la red.
	wsOutboundQueueLen = 1024
	wsOutboundMaxBytes = 32 << 20
)

var wsEventPool = sync.Pool{
	New: func() any {
		return &WSEventEnvelope{}
	},
}

func newWSConn(id string, conn *websocket.Conn) *WSConn {
	return &WSConn{
		ID:       id,
		Conn:     conn,
		outbound: make(chan []byte, wsOutboundQueueLen),
		done:     make(chan struct{}),
	}
}

// enqueue deja data en la cola de salida sin esperar a la red. Devuelve false si la conexion ya
// se retiro o si la cola esta llena, por mensajes o por bytes.
func (c *WSConn) enqueue(data []byte) bool {
	select {
	case <-c.done:
		return false
	default:
	}
	n := int64(len(data))
	// Un mensaje solo se rechaza si ya hay algo pendiente: uno enorme cabe si la cola esta vacia.
	if q := c.queuedBytes.Add(n); q > wsOutboundMaxBytes && q > n {
		c.queuedBytes.Add(-n)
		return false
	}
	select {
	case c.outbound <- data:
		return true
	default:
		c.queuedBytes.Add(-n)
		return false
	}
}

// write escribe un mensaje de datos con plazo. Solo lo llama writeLoop.
func (c *WSConn) write(data []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.Conn.SetWriteDeadline(time.Now().Add(wsWriteTimeout))
	return c.Conn.WriteMessage(websocket.TextMessage, data)
}

// retire detiene el escritor y cierra el transporte, lo que desbloquea una escritura atascada.
// Puede llamarse varias veces y no toma writeMu: no debe esperar a una escritura en curso.
func (c *WSConn) retire() {
	c.retireOnce.Do(func() { close(c.done) })
	_ = c.Conn.Close()
}

// writeLoop es el unico escritor de datos de c. Saca los mensajes en orden; si una escritura
// falla o vence su plazo, retira la conexion.
func (m *WSEventManager) writeLoop(c *WSConn) {
	defer util.HandlePanicInModuleThen("events/WSEventManager/writeLoop", func() { m.RemoveConnIfSame(c.ID, c.Conn) })
	for {
		select {
		case <-c.done:
			return
		case data := <-c.outbound:
			c.queuedBytes.Add(-int64(len(data)))
			if err := c.write(data); err != nil {
				m.RemoveConnIfSame(c.ID, c.Conn)
				return
			}
		}
	}
}

// marshalWSEvent serializa el sobre de un evento reutilizando los sobres de wsEventPool.
func marshalWSEvent(t string, payload interface{}) ([]byte, error) {
	env := wsEventPool.Get().(*WSEventEnvelope)
	env.Type = t
	env.Payload = payload
	env.Timestamp = time.Now().UnixMilli()
	data, err := json.Marshal(env)
	env.Payload = nil // Reset for GC
	wsEventPool.Put(env)
	return data, err
}

// NewWSEventManager creates a new WSEventManager instance for App.
func NewWSEventManager(logger *zerolog.Logger, dispatcher Dispatcher, shutdownCtx context.Context) *WSEventManager {
	ret := &WSEventManager{
		Logger:         logger,
		Conns:          make([]*WSConn, 0),
		ShutdownSignal: make(chan struct{}, 1),
		dispatcher:     dispatcher,
		shutdownCtx:    shutdownCtx,
	}

	// Start bridging internal events to WebSockets
	if dispatcher != nil {
		go func() {
			defer util.HandlePanicInModuleThen("events/WSEventManager/Bridge", func() {})
			ch := dispatcher.Subscribe("*")
			defer dispatcher.Unsubscribe("*", ch)
			for {
				select {
				case <-ret.shutdownCtx.Done():
					return
				case e := <-ch:
					// Avoid loops: don't bridge events that might have originated from WS if they use the same topics
					// playback-heartbeat-progress se queda en servidor (telemetría interna):
					// republicarlo haría eco a todos los clientes cada 5s sin clientID.
					if e.Topic == "playback-heartbeat-progress" {
						continue
					}
					ret.SendEvent(e.Topic, e.Payload)
				}
			}
		}()
	}
	return ret
}

// Dispatcher returns the event dispatcher.
func (m *WSEventManager) Dispatcher() Dispatcher {
	return m.dispatcher
}

// ExitIfNoConnsAsDesktopSidecar watches the desktop host process when available.
// Legacy launchers fall back to shutting down after 60 seconds without WebSockets.
func (m *WSEventManager) ExitIfNoConnsAsDesktopSidecar() {
	// A renderer can disconnect during HMR, login, suspend or navigation while
	// its desktop host still owns the server. Watch that host instead of the UI.
	parentPID := int32(os.Getppid())
	if raw := os.Getenv("KAMEHOUSE_DESKTOP_PARENT_PID"); raw != "" {
		if pid, err := strconv.ParseInt(raw, 10, 32); err == nil && pid > 0 {
			parentPID = int32(pid)
		}
	}
	if parent, err := process.NewProcess(parentPID); err == nil {
		if name, err := parent.Name(); err == nil && strings.TrimSuffix(strings.ToLower(name), ".exe") == "kamehouse-desktop" {
			m.Logger.Info().Int32("pid", parentPID).Msg("desktop sidecar: Monitoring desktop host")
			go m.monitorDesktopHost(parent.IsRunning, 5*time.Second)
			return
		}
	}
	go func() {
		defer util.HandlePanicInModuleThen("events/ExitIfNoConnsAsDesktopSidecar", func() {})

		m.Logger.Info().Msg("ws: Monitoring connection as desktop sidecar")
		// Create a ticker to check connection every 5 seconds
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()

		// Track connection loss time
		var connectionLostTime time.Time
		exitTimeout := 60 * time.Second

		for {
			select {
			case <-m.shutdownCtx.Done():
				return
			case <-ticker.C:
			}
			// Check WebSocket connection status (protected read)
			m.connsMu.RLock()
			connsEmpty := len(m.Conns) == 0
			hadConn := m.hasHadConnection
			m.connsMu.RUnlock()

			if connsEmpty && hadConn {
				// If not connected and first detection of connection loss
				if connectionLostTime.IsZero() {
					m.Logger.Warn().Msg("ws: No connection detected. Starting countdown...")
					connectionLostTime = time.Now()
				}

				// Check if connection has been lost for more than exitTimeout
				if time.Since(connectionLostTime) > exitTimeout {
					m.Logger.Warn().Msg("ws: No connection detected for 60 seconds. Requesting shutdown...")
					// Signal shutdown instead of os.Exit to allow graceful cleanup
					select {
					case m.ShutdownSignal <- struct{}{}:
					default:
					}
					return
				}
			} else {
				// Connection is active, reset connection lost time
				connectionLostTime = time.Time{}
			}
		}
	}()
}

func (m *WSEventManager) monitorDesktopHost(isRunning func() (bool, error), interval time.Duration) {
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-m.shutdownCtx.Done():
			return
		case <-ticker.C:
			running, err := isRunning()
			// An inspection failure is not proof that the host exited.
			if err == nil && !running {
				m.Logger.Info().Msg("desktop sidecar: Desktop host exited, requesting shutdown")
				m.TriggerShutdown()
				return
			}
		}
	}
}

// TriggerShutdown signals the server to initiate graceful shutdown immediately.
func (m *WSEventManager) TriggerShutdown() {
	if m != nil && m.ShutdownSignal != nil {
		select {
		case m.ShutdownSignal <- struct{}{}:
		default:
		}
	}
}

// AddConn registers a new websocket connection.
func (m *WSEventManager) AddConn(id string, conn *websocket.Conn) {
	m.connsMu.Lock()
	if m.closed || (m.shutdownCtx != nil && m.shutdownCtx.Err() != nil) {
		m.connsMu.Unlock()
		_ = conn.Close()
		return
	}
	var oldConn *WSConn
	for i, c := range m.Conns {
		if c.ID == id {
			oldConn = c
			m.Conns = append(m.Conns[:i], m.Conns[i+1:]...)
			break
		}
	}
	m.hasHadConnection = true
	wc := newWSConn(id, conn)
	m.Conns = append(m.Conns, wc)
	m.connsMu.Unlock()

	go m.writeLoop(wc)
	if oldConn != nil {
		oldConn.retire()
	}
}

// Close releases hijacked WebSocket connections, which http.Server.Shutdown
// does not close. It also rejects upgrades that finish after shutdown starts.
// Closing the transport unblocks readers and writers without acquiring writeMu.
func (m *WSEventManager) Close() {
	m.closeOnce.Do(func() {
		m.connsMu.Lock()
		m.closed = true
		conns := m.Conns
		m.Conns = nil
		m.connsMu.Unlock()
		for _, conn := range conns {
			conn.retire()
		}
	})
}

// RemoveConnIfSame quita y cierra la conexion registrada bajo id solo si sigue siendo conn.
// Un cliente que reconecta con el mismo id reemplaza (y cierra) la anterior en AddConn: el
// handler viejo, al fallar su lectura, o un envio fallido sobre ella no deben sacar ni
// cerrar la conexion nueva que ahora lleva ese id.
func (m *WSEventManager) RemoveConnIfSame(id string, conn *websocket.Conn) {
	m.connsMu.Lock()
	var connToClose *WSConn
	for i, c := range m.Conns {
		if c.ID == id && c.Conn == conn {
			connToClose = c
			m.Conns = append(m.Conns[:i], m.Conns[i+1:]...)
			break
		}
	}
	m.connsMu.Unlock()

	if connToClose != nil {
		connToClose.retire()
	}
}

// WritePong writes a pong control frame safely synchronized with writeMu.
func (m *WSEventManager) WritePong(id string, appData string, deadline time.Time) error {
	m.connsMu.RLock()
	var targetConn *WSConn
	for _, conn := range m.Conns {
		if conn.ID == id {
			targetConn = conn
			break
		}
	}
	m.connsMu.RUnlock()

	if targetConn == nil {
		return nil
	}

	targetConn.writeMu.Lock()
	defer targetConn.writeMu.Unlock()
	return targetConn.Conn.WriteControl(websocket.PongMessage, []byte(appData), deadline)
}

// SendEvent sends a websocket event to all connected clients. Solo encola en cada conexion:
// un cliente lento no retrasa al emisor ni a los demas (ver enqueue).
func (m *WSEventManager) SendEvent(t string, payload interface{}) {
	m.connsMu.RLock()
	hasConns := len(m.Conns) > 0
	m.connsMu.RUnlock()
	if !hasConns {
		return
	}

	if t != PlaybackManagerProgressPlaybackState && payload == nil {
		m.Logger.Trace().Str("type", t).Msg("ws: Sending message")
	}

	data, err := marshalWSEvent(t, payload)
	if err != nil {
		return
	}

	m.connsMu.RLock()
	defer m.connsMu.RUnlock()
	for _, conn := range m.Conns {
		if !conn.enqueue(data) {
			m.Logger.Debug().Str("type", t).Str("clientId", conn.ID).Msg("ws: dropping message: client queue full or connection closed")
		}
	}
}

// SendEventTo sends a websocket event to the specified client.
func (m *WSEventManager) SendEventTo(clientID string, t string, payload interface{}, noLog ...bool) {
	m.connsMu.RLock()
	var targetConn *WSConn
	for _, conn := range m.Conns {
		if conn.ID == clientID {
			targetConn = conn
			break
		}
	}
	m.connsMu.RUnlock()

	if targetConn == nil {
		return
	}

	if len(noLog) == 0 || !noLog[0] {
		m.Logger.Trace().Str("type", t).Str("clientId", clientID).Msg("ws: Sending message to client")
	}

	data, err := marshalWSEvent(t, payload)
	if err != nil {
		return
	}
	if !targetConn.enqueue(data) {
		m.Logger.Debug().Str("type", t).Str("clientId", clientID).Msg("ws: dropping message: client queue full or connection closed")
	}
}
