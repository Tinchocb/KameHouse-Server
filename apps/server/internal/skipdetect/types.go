package skipdetect

import "context"

// Theme es un opening/ending oficial de una serie según AnimeThemes.moe. Vive en
// este paquete (no en api/animethemes) para que el cliente concreto lo produzca
// sin que skipdetect dependa del paquete HTTP: skipdetect define el contrato,
// api/animethemes lo implementa.
type Theme struct {
	Slug string // "OP1", "OP2", "ED1"...
	Type string // "OP" | "ED"
	// Episodes es la lista de rangos de episodios a los que aplica el theme,
	// tal como los expone AnimeThemes ("1-12", "1, 3-5", "" = todos).
	Episodes string
	AudioURL string // link al audio (.ogg) del theme
}

// SubSourceInfo describe la pista y origen de subtítulos leídos para un episodio.
type SubSourceInfo struct {
	Origin     string   `json:"origin"` // "extsubs" | "cache" | "mkv-cued" | "ondemand" | "none"
	Format     string   `json:"format"` // "ass" | "srt" | "vtt" | ""
	TrackName  string   `json:"trackName,omitempty"`
	Language   string   `json:"language,omitempty"`
	EventCount int      `json:"eventCount"`
	Notes      []string `json:"notes,omitempty"`
}

// SegmentDiagnosis describe un segmento detectado (OP, Recap, ED o Preview) y
// las señales que lo justifican.
type SegmentDiagnosis struct {
	Start      float64  `json:"start"`
	End        float64  `json:"end"`
	Confidence float64  `json:"confidence"`
	Signals    []string `json:"signals"`
}

// EpisodeDiagnosis es el resultado explicable del diagnóstico de skips por subtítulos.
type EpisodeDiagnosis struct {
	EpisodeNumber int               `json:"episodeNumber"`
	SagaKey       string            `json:"sagaKey,omitempty"`
	Duration      float64           `json:"duration"`
	Source        SubSourceInfo     `json:"source"`
	Op            *SegmentDiagnosis `json:"op,omitempty"`
	Recap         *SegmentDiagnosis `json:"recap,omitempty"`
	Ed            *SegmentDiagnosis `json:"ed,omitempty"`
	Preview       *SegmentDiagnosis `json:"preview,omitempty"`
	Warnings      []string          `json:"warnings,omitempty"`
	NeedsFallback bool              `json:"needsFallback"`
}

// SagaSkipProfile resume estilos, frases de activación y duraciones aprendidas
// automáticamente desde episodios representativos de una misma saga/temporada.
type SagaSkipProfile struct {
	SagaKey         string   `json:"sagaKey"`
	SampleEpisodes  []int    `json:"sampleEpisodes"`
	OpStyles        []string `json:"opStyles,omitempty"`
	EdStyles        []string `json:"edStyles,omitempty"`
	RecapPhrases    []string `json:"recapPhrases,omitempty"`
	PreviewPhrases  []string `json:"previewPhrases,omitempty"`
	TypicalOpDurSec float64  `json:"typicalOpDurSec,omitempty"`
	TypicalEdDurSec float64  `json:"typicalEdDurSec,omitempty"`
}

// SubtitleLLMRefiner es el hook opcional para Fase 2 (refinamiento con LLM cuando
// las heurísticas determinísticas dejan segmentos ambiguos). Nil en Fase 1.
type SubtitleLLMRefiner interface {
	Refine(ctx context.Context, diag EpisodeDiagnosis, events []SubEvent) (*EpisodeDiagnosis, error)
}

