package handlers

import (
	"context"
	"time"

	"github.com/rs/zerolog"
)

// requestSteps mide los pasos de una petición. Si en total pasa de SlowRequestThreshold, deja
// en el log cuánto tardó cada uno, con el trace_id del aviso "Slow request detected": así una
// petición lenta dice en qué se le fue el tiempo. Un *requestSteps nil no mide nada.
type requestSteps struct {
	start, last time.Time
	steps       []requestStep
}

type requestStep struct {
	name string
	took time.Duration
}

func newRequestSteps() *requestSteps {
	now := time.Now()
	return &requestSteps{start: now, last: now}
}

// done cierra el paso en curso: lo que pasó desde la marca anterior.
func (s *requestSteps) done(name string) {
	if s == nil {
		return
	}
	now := time.Now()
	s.steps = append(s.steps, requestStep{name: name, took: now.Sub(s.last)})
	s.last = now
}

// took anota un paso que corrió en paralelo con otro, sin mover la marca.
func (s *requestSteps) took(name string, d time.Duration) {
	if s == nil {
		return
	}
	s.steps = append(s.steps, requestStep{name: name, took: d})
}

// logIfSlow escribe el desglose (en milisegundos) si la petición fue lenta.
func (s *requestSteps) logIfSlow(ctx context.Context, logger *zerolog.Logger, msg, path string) {
	if s == nil || logger == nil {
		return
	}
	total := time.Since(s.start)
	if total < SlowRequestThreshold {
		return
	}
	ev := logger.Info().Str("path", path).Dur("total", total)
	if id := GetTraceID(ctx); id != "" {
		ev = ev.Str("trace_id", id)
	}
	for _, st := range s.steps {
		ev = ev.Dur(st.name, st.took)
	}
	ev.Msg(msg)
}
