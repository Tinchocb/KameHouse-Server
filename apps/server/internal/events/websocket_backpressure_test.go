package events

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

// Un cliente que deja de leer no debe frenar a los demas: SendEvent solo encola. Antes, cada
// escritura atascada bloqueaba al emisor hasta 2 s, y el puente del dispatcher (buffer de 100
// eventos) perdia eventos para todos los clientes mientras tanto.
func TestSendEventDoesNotWaitForStalledClient(t *testing.T) {
	logger := zerolog.Nop()
	m := NewWSEventManager(&logger, nil, context.Background())
	t.Cleanup(m.Close)

	stalledServer, _ := shutdownSocketPair(t) // este cliente nunca lee
	m.AddConn("stalled", stalledServer)
	healthyServer, healthyClient := shutdownSocketPair(t)
	m.AddConn("healthy", healthyServer)

	// 96 x 256 KiB (24 MiB): basta para llenar los buffers del socket atascado y queda bajo el tope
	// de bytes pendientes, para que el cliente sano no pierda nada por ser demasiado rapido.
	const messages = 96
	payload := strings.Repeat("x", 256<<10)

	// El cliente sano lee mientras se envia: si no, su propia cola se llenaria y la prueba
	// mediria una cola llena en vez de un cliente atascado.
	healthy := make(chan error, 1)
	go func() {
		_ = healthyClient.SetReadDeadline(time.Now().Add(10 * time.Second))
		for i := range messages {
			_, data, err := healthyClient.ReadMessage()
			if err != nil {
				healthy <- fmt.Errorf("mensaje %d: %w", i, err)
				return
			}
			var env struct {
				Type string `json:"type"`
			}
			if err := json.Unmarshal(data, &env); err != nil {
				healthy <- fmt.Errorf("mensaje %d: JSON invalido: %w", i, err)
				return
			}
			if want := fmt.Sprintf("t%03d", i); env.Type != want {
				healthy <- fmt.Errorf("llego %q en la posicion %d, se esperaba %q", env.Type, i, want)
				return
			}
		}
		healthy <- nil
	}()

	start := time.Now()
	for i := range messages {
		m.SendEvent(fmt.Sprintf("t%03d", i), payload)
	}
	elapsed := time.Since(start)
	t.Logf("SendEvent x%d con un cliente atascado: %s", messages, elapsed)
	if elapsed > time.Second {
		t.Fatalf("SendEvent tardo %s con un cliente atascado; debe encolar sin esperar a la red", elapsed)
	}

	if err := <-healthy; err != nil {
		t.Fatalf("cliente sano: %v", err)
	}

	// El cliente atascado no puede quedarse registrado: su escritura vence y se retira.
	deadline := time.Now().Add(6 * time.Second)
	for {
		m.connsMu.RLock()
		n := len(m.Conns)
		m.connsMu.RUnlock()
		if n == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("el cliente atascado sigue registrado: %d conexiones", n)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// La cola acota los mensajes y los bytes pendientes por cliente, deshace las sumas rechazadas y
// no acepta nada cuando la conexion ya se retiro.
func TestWSConnEnqueueBoundsQueueAndRejectsRetired(t *testing.T) {
	c := &WSConn{outbound: make(chan []byte, 2), done: make(chan struct{})}
	if !c.enqueue([]byte("a")) || !c.enqueue([]byte("b")) {
		t.Fatal("la cola con espacio rechazo un mensaje")
	}
	if c.enqueue([]byte("c")) {
		t.Fatal("la cola llena acepto un mensaje mas")
	}

	byBytes := &WSConn{outbound: make(chan []byte, 8), done: make(chan struct{})}
	big := make([]byte, wsOutboundMaxBytes-1024)
	if !byBytes.enqueue(big) {
		t.Fatal("un mensaje grande debe caber si la cola esta vacia")
	}
	if byBytes.enqueue(make([]byte, 2048)) {
		t.Fatal("se acepto un mensaje que supera el tope de bytes pendientes")
	}
	if got, want := byBytes.queuedBytes.Load(), int64(len(big)); got != want {
		t.Fatalf("bytes pendientes = %d, se esperaba %d: el rechazo debe deshacer su suma", got, want)
	}

	close(c.done)
	if c.enqueue([]byte("d")) {
		t.Fatal("una conexion retirada acepto un mensaje")
	}
}
