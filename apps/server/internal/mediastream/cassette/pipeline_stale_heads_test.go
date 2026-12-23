package cassette

import "testing"

// Un timeout de espera no debe reiniciar la cabeza que produce el segmento pedido: esa
// conserva su progreso. Sólo caen las cabezas que no lo cubren (liberan slots del governor).
func TestKillStaleHeadsKeepsHeadProducingSegment(t *testing.T) {
	p := &Pipeline{killCh: make(chan struct{})}

	covering := p.claimHeadSlotLocked(head{start: 300, segment: 300, end: 400, gen: 1})
	stale := p.claimHeadSlotLocked(head{start: 10, segment: 10, end: 110, gen: 2})

	p.killStaleHeads(350)

	if p.heads[covering].dying || p.heads[covering].segment != 300 {
		t.Fatalf("la cabeza que cubre el segmento fue tocada: %+v", p.heads[covering])
	}
	if !p.heads[stale].dying {
		t.Fatalf("la cabeza que no cubre el segmento debía marcarse como muerta: %+v", p.heads[stale])
	}
}

// Cuando video salta al segmento 137 y avanza rápido (p. ej. transmux hasta el 150)
// antes de que llegue el pedido de audio del mismo salto, audio no debe matar la cabeza
// recién lanzada de video ni abortar su canal de espera.
func TestKillStalePipelineHeadsPreservesSiblingHeadOnSameSeek(t *testing.T) {
	video := &Pipeline{label: "video (original/transmux)", killCh: make(chan struct{})}
	audio := &Pipeline{label: "audio 0", killCh: make(chan struct{})}
	s := &Session{
		videos: map[Quality]*Pipeline{Original: video},
		audios: map[int32]*Pipeline{0: audio},
	}

	// Estado al saltar: audio seguía en la zona anterior [0, 100) en el segmento 88.
	oldAudio := audio.claimHeadSlotLocked(head{start: 0, segment: 88, end: 100, gen: 1})

	// 1. Video detecta el salto a 137: mata el head viejo de audio y lanza [137, 237).
	s.KillStalePipelineHeads(137)
	if !audio.heads[oldAudio].dying {
		t.Fatalf("el head viejo de audio [0,100) debía morir al saltar a 137: %+v", audio.heads[oldAudio])
	}

	freshVideo := video.claimHeadSlotLocked(head{start: 137, segment: 150, end: 237, gen: 2})

	// 2. Audio llega con el mismo salto a 137 (o ±1 segmento): el head nuevo de video sigue vivo.
	s.KillStalePipelineHeads(137)
	if video.heads[freshVideo].dying || video.heads[freshVideo].segment != 150 {
		t.Fatalf("audio mató el head nuevo de video en el mismo salto: %+v", video.heads[freshVideo])
	}
	select {
	case <-video.killCh:
		t.Fatal("audio cerró killCh de video pese a no matar ninguna cabeza suya")
	default:
	}

	// Incluso si audio llega a un segmento vecino (136 o 138), no se mata la cabeza de video.
	s.KillStalePipelineHeads(136)
	s.KillStalePipelineHeads(138)
	if video.heads[freshVideo].dying {
		t.Fatalf("un segmento vecino al salto no debía matar el head de video: %+v", video.heads[freshVideo])
	}

	// 3. Un segundo salto real (p. ej. a 190, 40 segmentos por delante de 150) sí mata la cabeza.
	s.KillStalePipelineHeads(190)
	if !video.heads[freshVideo].dying {
		t.Fatalf("un nuevo salto lejos de la frontera debía matar la cabeza: %+v", video.heads[freshVideo])
	}
}

func TestHeadCoversSeek(t *testing.T) {
	cases := []struct {
		name string
		h    head
		seg  int32
		want bool
	}{
		{"mismo salto ya adelantado", head{start: 137, segment: 150, end: 237}, 137, true},
		{"mismo salto vecino -1", head{start: 137, segment: 150, end: 237}, 136, true},
		{"mismo salto recién lanzado", head{start: 137, segment: 137, end: 237}, 137, true},
		{"frontera justo detrás del destino", head{start: 100, segment: 185, end: 200}, 188, true},
		{"head viejo fuera de rango", head{start: 0, segment: 88, end: 100}, 137, false},
		{"head muy atrás aunque end cubra", head{start: 137, segment: 140, end: 237}, 190, false},
		{"salto atrás lejos del inicio", head{start: 137, segment: 145, end: 237}, 20, false},
		{"head inactivo", deletedHead, 137, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := headCoversSeek(tc.h, tc.seg, seekThreshold); got != tc.want {
				t.Errorf("headCoversSeek(%+v, %d) = %v, want %v", tc.h, tc.seg, got, tc.want)
			}
		})
	}
}
