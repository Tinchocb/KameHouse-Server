package skipdetect

import (
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/goccy/go-json"
	"github.com/rs/zerolog"
	ffprobe "gopkg.in/vansante/go-ffprobe.v2"
	"gorm.io/gorm/clause"

	"kamehouse/internal/database/db"
	"kamehouse/internal/database/models"
	"kamehouse/internal/database/models/dto"
	"kamehouse/internal/events"
	"kamehouse/internal/mediastream/videofile"
	"kamehouse/internal/mkvsubs"
	"kamehouse/internal/util/ffmpegutil"
	"kamehouse/internal/util/filecache"
)

// protectedSources son las fuentes de skip times que NUNCA se sobrescriben con
// una detección automática: marcas manuales del usuario y resultados previos de
// AnimeThemes (ya medidos sobre el archivo real). El scan reemplaza filas de baja
// confianza (heuristic/propagated/fpcross/subtitle) o episodios sin fila.
//
// "aniskip" son marcas de la comunidad tomadas sobre OTRA release (broadcast TV,
// otro corte), así que pueden venir corridas o infladas respecto de los archivos del
// usuario. Las detecciones medidas sobre el archivo real (AnimeThemes, fpcross y
// subtítulos de alta confianza cuando no hay audio) pueden reemplazarlas. Ver buildRows.
var protectedSources = map[string]bool{
	"manual":      true,
	"animethemes": true,
}

// detResult es el resultado de detección para un episodio, listo para persistir.
type detResult struct {
	OpStart, OpEnd           float64
	EdOffset, EdEnd          float64
	RecapStart, RecapEnd     float64
	PreviewStart, PreviewEnd float64
	Confidence               float64
	Source                   string
}

// episodeFile es un episodio local con su duración y su track de audio resueltos.
type episodeFile struct {
	Path          string
	EpisodeNumber int
	SagaKey       string
	Title         string
	Duration      float64
	// AudioIdx es el track de audio a huellar (índice relativo, `-map 0:a:N`).
	// -1 = dejar que ffmpeg elija.
	AudioIdx int
	// Input es lo que ffmpeg/ffprobe abren (en Drive, la URL interna de loopback). Path
	// sigue siendo la identidad del episodio: claves de caché y logs.
	Input string

	// Metadatos internos para caché de subtítulos, probing diferido y persistencia segura.
	HasDuration  bool
	HasAudioInfo bool
	FileSize     int64
	FileModTime  int64
	FileHash     string
	localFile    *dto.LocalFile
}

// inputPath devuelve la entrada de ffmpeg/ffprobe del episodio; sin resolver cae a Path.
func (ep episodeFile) inputPath() string {
	if ep.Input != "" {
		return ep.Input
	}
	return ep.Path
}

// japaneseLangTags son las etiquetas de idioma con las que un track japonés
// puede venir marcado en un contenedor.
var japaneseLangTags = map[string]bool{"jpn": true, "ja": true, "jp": true, "japanese": true}

// japaneseAudioIndex devuelve el indice (relativo a los streams de audio) del primer
// track japones de un ffprobe ya hecho, o -1 si no hay ninguno. Permite reutilizar un
// unico ffprobe para la duracion y para elegir el track.
//
// La referencia de AnimeThemes es SIEMPRE el audio japonés original, pero los
// dubs suelen re-grabar la OP/ED en su idioma: el track latino de Dragon Ball Z
// y GT tiene los openings cantados en español y no matchea nunca (GT hasta
// rotula un track como "Opening y Endings [Traducidos]"). Encima, la elección
// automática de ffmpeg no es estable ni entre episodios de la misma serie, así
// que sin esto el Método A daba resultados no deterministas.
func isJapaneseAudioTitle(title string) bool {
	t := strings.ToLower(strings.TrimSpace(title))
	if t == "" {
		return false
	}
	return strings.Contains(t, "japon") || strings.Contains(t, "japan") || strings.Contains(t, "jpn") || strings.Contains(t, "nihon")
}

func japaneseAudioIndex(data *ffprobe.ProbeData) int {
	audioIdx := 0
	fallbackIdx := -1
	for _, s := range data.Streams {
		if s.CodecType != "audio" {
			continue
		}
		if japaneseLangTags[strings.ToLower(strings.TrimSpace(s.Tags.Language))] {
			return audioIdx
		}
		if fallbackIdx < 0 && isJapaneseAudioTitle(s.Tags.Title) {
			fallbackIdx = audioIdx
		}
		audioIdx++
	}
	return fallbackIdx
}

// Detector orquesta la cadena de detección de intros/outros para una serie.
type Detector struct {
	db          *db.Database
	logger      *zerolog.Logger
	ws          events.WSEventManagerInterface
	cacheDir    string
	ffmpegPath  string
	ffprobePath string

	scanMu     sync.Mutex
	isScanning map[int]bool

	batchMu      sync.Mutex
	batchRunning bool // scan de biblioteca completa en curso (uno a la vez)

	attemptedMu sync.Mutex
	attempted   map[int]bool // trigger oportunista: máx. una vez por media por run

	athClient  AnimeThemesClient // Método A (puede ser nil → cae a Método B)
	fileCacher *filecache.Cacher // Método C: extracción on-demand de subs (puede ser nil)

	// inputResolver traduce una ruta de la biblioteca (gdrive://…) a algo que ffmpeg puede
	// abrir. Nil = la ruta tal cual (archivos locales).
	inputResolver func(path string) string

	// mkvSourceOpener abre fuentes MKV remotas (gdrive://…) para lectura quirúrgica por índice.
	mkvSourceOpener func(ctx context.Context, path string) (mkvsubs.Source, io.Closer, error)

	// llmRefiner permite refinar diagnósticos ambiguos en Fase 2 (nil en Fase 1).
	llmRefiner SubtitleLLMRefiner

	// onSeriesUpdated invalida cachés en memoria (p. ej. skipTimesCache en handlers) tras persistir resultados.
	onSeriesUpdated func(mediaID int)

	// probeFunc permite sustituir ffmpegutil.ProbeURL en tests unitarios.
	probeFunc func(ctx context.Context, ffprobePath, input string) (*ffprobe.ProbeData, error)
}

// SetOnSeriesUpdated registra un callback invocado cuando ScanSeries persiste marcas nuevas.
func (d *Detector) SetOnSeriesUpdated(fn func(mediaID int)) {
	d.onSeriesUpdated = fn
}

// SetInputResolver registra cómo abrir rutas que ffmpeg/ffprobe no leen por sí solos
// (gdrive://…). Sin esto los episodios de Drive fallan al huellar y quedan con duración
// por defecto.
func (d *Detector) SetInputResolver(fn func(path string) string) {
	d.inputResolver = fn
}

// SetMKVSourceOpener registra cómo abrir un archivo remoto (gdrive://…) como mkvsubs.Source.
func (d *Detector) SetMKVSourceOpener(fn func(ctx context.Context, path string) (mkvsubs.Source, io.Closer, error)) {
	d.mkvSourceOpener = fn
}

// SetLLMRefiner registra un refinador LLM opcional (Fase 2) para episodios ambiguos.
func (d *Detector) SetLLMRefiner(r SubtitleLLMRefiner) {
	d.llmRefiner = r
}

// ffmpegInput devuelve la entrada que ffmpeg/ffprobe deben abrir para path.
func (d *Detector) ffmpegInput(path string) string {
	if d.inputResolver == nil {
		return path
	}
	if in := d.inputResolver(path); in != "" {
		return in
	}
	return path
}

// AnimeThemesClient es el subconjunto del cliente de AnimeThemes que el detector
// necesita. Se define como interfaz para no acoplar el paquete al cliente HTTP
// concreto y poder testear el orquestador con un fake.
type AnimeThemesClient interface {
	GetThemesByMALID(ctx context.Context, malID int) ([]Theme, error)
	DownloadAudio(ctx context.Context, url, destPath string) error
}

// New construye un Detector. ffmpegPath/ffprobePath caen a los binarios del PATH
// si vienen vacíos. athClient puede ser nil (la cadena arranca en Método B).
// fileCacher puede ser nil (Método C solo usa subs ya extraídos, sin on-demand).
func New(database *db.Database, logger *zerolog.Logger, ws events.WSEventManagerInterface, cacheDir, ffmpegPath, ffprobePath string, athClient AnimeThemesClient, fileCacher *filecache.Cacher) *Detector {
	if ffmpegPath == "" {
		ffmpegPath = "ffmpeg"
	}
	if ffprobePath == "" {
		ffprobePath = "ffprobe"
	}
	return &Detector{
		db:          database,
		logger:      logger,
		ws:          ws,
		cacheDir:    cacheDir,
		ffmpegPath:  ffmpegPath,
		ffprobePath: ffprobePath,
		isScanning:  make(map[int]bool),
		attempted:   make(map[int]bool),
		athClient:   athClient,
		fileCacher:  fileCacher,
	}
}

// tryStartScanning marca la serie como en escaneo de forma atomica (test-and-set bajo
// scanMu). Devuelve false si ya habia un scan en curso para ese mediaID.
func (d *Detector) tryStartScanning(mediaID int) bool {
	d.scanMu.Lock()
	defer d.scanMu.Unlock()
	if d.isScanning[mediaID] {
		return false
	}
	d.isScanning[mediaID] = true
	return true
}

func (d *Detector) setScanning(mediaID int, scanning bool) {
	d.scanMu.Lock()
	defer d.scanMu.Unlock()
	if scanning {
		d.isScanning[mediaID] = true
		return
	}
	delete(d.isScanning, mediaID)
}

// IsScanning indica si ya hay un scan en curso para esta serie.
func (d *Detector) IsScanning(mediaID int) bool {
	d.scanMu.Lock()
	defer d.scanMu.Unlock()
	return d.isScanning[mediaID]
}

// MarkAttemptedOnce devuelve true la primera vez que se llama para un mediaID y
// false en las siguientes. Lo usa el trigger oportunista para lanzar un scan de
// fondo una sola vez por serie por run del servidor.
func (d *Detector) MarkAttemptedOnce(mediaID int) bool {
	d.attemptedMu.Lock()
	defer d.attemptedMu.Unlock()
	if d.attempted[mediaID] {
		return false
	}
	d.attempted[mediaID] = true
	return true
}

// ResetAttempted limpia la marca de intento para permitir que un trigger posterior
// vuelva a probar (por ejemplo, si el scan anterior falló o fue cancelado).
func (d *Detector) ResetAttempted(mediaID int) {
	d.attemptedMu.Lock()
	defer d.attemptedMu.Unlock()
	delete(d.attempted, mediaID)
}

func (d *Detector) emit(mediaID int, status, message string, percent int) {
	if d.ws == nil {
		return
	}
	payload := map[string]any{
		"mediaId": mediaID,
		"status":  status,
		"message": message,
	}
	if percent >= 0 {
		payload["percent"] = percent
	}
	d.ws.SendEvent("SKIP_SCAN_STATUS", payload)
}

func (d *Detector) probeURL(ctx context.Context, input string) (*ffprobe.ProbeData, error) {
	if d.probeFunc != nil {
		return d.probeFunc(ctx, d.ffprobePath, input)
	}
	return ffmpegutil.ProbeURL(ctx, d.ffprobePath, input)
}

// ScanSeries detecta y persiste skip times para todos los episodios locales de
// mediaID. Cadena: (1) Diagnóstico por subtítulos → (2) Audio: A AnimeThemes
// → B cross-episodio. No pisa fuentes protegidas (manual/animethemes); las filas
// aniskip (comunidad) ceden ante medidas reales sobre el archivo (animethemes,
// fpcross y subtítulos de alta confianza). Emite eventos SKIP_SCAN_STATUS.
func (d *Detector) ScanSeries(ctx context.Context, mediaID int) error {
	if !d.tryStartScanning(mediaID) {
		return errors.New("a skip scan is already in progress for this series")
	}
	defer d.setScanning(mediaID, false)

	d.emit(mediaID, "initializing", "Iniciando escaneo de marcas de skip...", -1)

	episodes, malID, err := d.loadEpisodes(ctx, mediaID)
	if err != nil {
		d.emit(mediaID, "error", "Error al cargar episodios de la serie.", -1)
		return err
	}
	if len(episodes) == 0 {
		d.emit(mediaID, "done", "No hay episodios locales para escanear.", -1)
		return nil
	}

	// Episodios que necesitan detección: sin fila o con fuente de baja confianza.
	// Las filas "aniskip" van en un set aparte: ceden ante audio (AnimeThemes / fpcross)
	// o subtítulos de alta confianza, pero no ante heurísticas de baja confianza.
	// Si la lectura falla, se aborta (fail closed): con `existing` vacío el
	// detector creería que todo necesita medición y el upsert pisaría marcas
	// protegidas (manual/animethemes) con resultados parciales.
	existing, err := d.existingSkipTimes(mediaID)
	if err != nil {
		d.logger.Error().Err(err).Int("mediaId", mediaID).Msg("skipdetect: no se pudieron leer marcas existentes, se aborta el escaneo")
		d.emit(mediaID, "error", "Error al leer las marcas existentes en la base de datos.", -1)
		return err
	}
	need := make(map[int]bool)
	aniskipOnly := make(map[int]bool)
	animethemesEnrich := make(map[int]bool)
	for _, ep := range episodes {
		row, has := existing[ep.EpisodeNumber]
		switch {
		case !has || (!protectedSources[row.Source] && row.Source != "aniskip"):
			need[ep.EpisodeNumber] = true
		case row.Source == "aniskip":
			aniskipOnly[ep.EpisodeNumber] = true
		case row.Source == "animethemes" && (row.RecapEnd == 0 || row.PreviewEnd == 0):
			animethemesEnrich[ep.EpisodeNumber] = true
		}
	}
	if len(need) == 0 && len(aniskipOnly) == 0 && len(animethemesEnrich) == 0 {
		d.emit(mediaID, "done", "Todos los episodios ya tienen marcas confiables.", -1)
		return nil
	}

	results := make(map[int]detResult)

	// Paso 1: Diagnóstico por subtítulos (primario; rápido y funciona en local y Drive).
	// Se saltean episodios ya completos excepto una muestra acotada por saga (hasta 4)
	// cuando hay episodios activos en esa saga que necesitan contexto de perfil/letras.
	d.emit(mediaID, "matching", "Analizando subtítulos de la serie...", -1)
	activeForSubs := make(map[int]bool, len(need)+len(aniskipOnly)+len(animethemesEnrich))
	for ep := range need {
		activeForSubs[ep] = true
	}
	for ep := range aniskipOnly {
		activeForSubs[ep] = true
	}
	for ep := range animethemesEnrich {
		activeForSubs[ep] = true
	}
	paso1Episodes := selectEpisodesForSubtitleDiag(episodes, activeForSubs)
	diags, eventsByEp, sagaCtx := d.diagnoseEpisodesWithContext(ctx, paso1Episodes)

	epByNum := make(map[int]episodeFile, len(episodes))
	for _, ep := range episodes {
		epByNum[ep.EpisodeNumber] = ep
	}
	sagaKeyFor := func(ep episodeFile) string {
		if strings.TrimSpace(ep.SagaKey) != "" {
			return strings.TrimSpace(ep.SagaKey)
		}
		return "default"
	}

	// audioRefine guarda episodios cuyo OP+ED se resolvieron por subtítulos en Paso 1,
	// pero cuyo ED de letras puede arrancar 10–15 s tarde tras una intro instrumental:
	// siguen elegibles para refinamiento de audio en Paso 2 (con el resultado de
	// subtítulos preservado como fallback si el audio no matchea).
	audioRefine := make(map[int]bool)

	for _, ep := range episodes {
		epNum := ep.EpisodeNumber
		diag, ok := diags[epNum]
		if aniskipOnly[epNum] {
			row := existing[epNum]
			sctx := sagaCtx[sagaKeyFor(ep)]
			evs := eventsByEp[epNum]
			r := detResult{
				OpStart:      row.OpStart,
				OpEnd:        row.OpEnd,
				EdOffset:     row.EdOffset,
				EdEnd:        row.EdEnd,
				RecapStart:   row.RecapStart,
				RecapEnd:     row.RecapEnd,
				PreviewStart: row.PreviewStart,
				PreviewEnd:   row.PreviewEnd,
				Source:       row.Source,
				Confidence:   row.Confidence,
			}
			changed := false
			if r.RecapEnd > 0 && isBogusAniskipRecap(r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd) {
				r.RecapStart, r.RecapEnd = 0, 0
				changed = true
			}
			if r.EdOffset > 0 && ep.Duration > 0 {
				if r.EdOffset >= ep.Duration || r.EdEnd > ep.Duration+15.0 {
					r.EdOffset, r.EdEnd = 0, 0
					changed = true
				} else if r.EdEnd > ep.Duration {
					r.EdEnd = ep.Duration
					changed = true
				}
			}
			previewStartRef := r.PreviewStart
			if previewStartRef <= 0 && ok && diag.Preview != nil {
				previewStartRef = diag.Preview.Start
			}

			if ok {
				opReplaced := false
				if diag.Op != nil && diag.Op.Confidence >= subHighConfThreshold && ValidOpWindow(diag.Op.Start, diag.Op.End) &&
					shouldSubOpSupersedeAniskip(r.OpStart, r.OpEnd, diag.Op.Start, diag.Op.End) {
					r.OpStart, r.OpEnd = diag.Op.Start, diag.Op.End
					r.Source = "subtitle"
					r.Confidence = diag.Op.Confidence
					changed = true
					opReplaced = true
					if r.RecapEnd > 0 && isBogusAniskipRecap(r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd) {
						r.RecapStart, r.RecapEnd = 0, 0
					}
				}
				if diag.Ed != nil && diag.Ed.Confidence >= subHighConfThreshold && ValidEdWindow(diag.Ed.Start, diag.Ed.End, ep.Duration) &&
					shouldSubEdSupersedeAniskip(r.EdOffset, r.EdEnd, diag.Ed.Start, diag.Ed.End, ep.Duration, previewStartRef) {
					if diag.Preview == nil || diag.Ed.End <= diag.Preview.Start+2.0 {
						r.EdOffset, r.EdEnd = diag.Ed.Start, diag.Ed.End
						if r.Source == "aniskip" || diag.Ed.Confidence > r.Confidence {
							r.Source = "subtitle"
							r.Confidence = diag.Ed.Confidence
						}
						changed = true
					}
				}
				if r.RecapEnd == 0 || opReplaced {
					recap := diag.Recap
					opDiffers := diag.Op == nil || diag.Op.Confidence < subHighConfThreshold ||
						math.Abs(r.OpStart-diag.Op.Start) > 0.5 || math.Abs(r.OpEnd-diag.Op.End) > 0.5
					if r.OpEnd > 0 && (recap == nil || opDiffers) {
						if better := diagnoseRecapSegment(evs, &SegmentDiagnosis{Start: r.OpStart, End: r.OpEnd}, sctx.OpRepeated[epNum], ep.Title, sctx.Profile); better != nil {
							recap = better
						}
					}
					if recap != nil && (recap.Start != r.RecapStart || recap.End != r.RecapEnd) {
						r.RecapStart, r.RecapEnd = recap.Start, recap.End
						changed = true
					}
				}
				if r.OpEnd > 0 && r.RecapEnd > 0 {
					bs, be := bridgeOpRecap(evs, r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd, sctx.OpRepeated[epNum], sctx.Profile)
					if bs != r.RecapStart || be != r.RecapEnd {
						r.RecapStart, r.RecapEnd = bs, be
						changed = true
					}
				}
				if r.PreviewEnd == 0 && diag.Preview != nil {
					if r.EdOffset <= 0 || diag.Preview.Start >= r.EdEnd-2.0 {
						r.PreviewStart, r.PreviewEnd = diag.Preview.Start, diag.Preview.End
						changed = true
					} else if rep := redetectPreviewAfter(evs, r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
						r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
						changed = true
					}
				}
			}
			if r.EdOffset > 0 && r.PreviewStart > 0 && r.PreviewStart < r.EdEnd-2.0 {
				if rep := redetectPreviewAfter(evs, r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
					r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
				} else {
					r.PreviewStart, r.PreviewEnd = 0, 0
				}
				changed = true
			}
			if changed {
				results[epNum] = r
			}
			continue
		}
		if !ok {
			continue
		}
		if animethemesEnrich[epNum] {
			row := existing[epNum]
			sctx := sagaCtx[sagaKeyFor(ep)]
			evs := eventsByEp[epNum]
			r := detResult{
				OpStart:      row.OpStart,
				OpEnd:        row.OpEnd,
				EdOffset:     row.EdOffset,
				EdEnd:        row.EdEnd,
				RecapStart:   row.RecapStart,
				RecapEnd:     row.RecapEnd,
				PreviewStart: row.PreviewStart,
				PreviewEnd:   row.PreviewEnd,
				Source:       row.Source,
				Confidence:   row.Confidence,
			}
			changed := false
			if r.RecapEnd == 0 {
				recap := diag.Recap
				opDiffers := diag.Op == nil || diag.Op.Confidence < subHighConfThreshold ||
					math.Abs(row.OpStart-diag.Op.Start) > 0.5 || math.Abs(row.OpEnd-diag.Op.End) > 0.5
				if row.OpEnd > 0 && (recap == nil || opDiffers) {
					if better := diagnoseRecapSegment(evs, &SegmentDiagnosis{Start: row.OpStart, End: row.OpEnd}, sctx.OpRepeated[epNum], ep.Title, sctx.Profile); better != nil {
						recap = better
					}
				}
				if recap != nil {
					r.RecapStart, r.RecapEnd = recap.Start, recap.End
					changed = true
				}
			}
			if r.OpEnd > 0 && r.RecapEnd > 0 {
				bs, be := bridgeOpRecap(evs, r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd, sctx.OpRepeated[epNum], sctx.Profile)
				if bs != r.RecapStart || be != r.RecapEnd {
					r.RecapStart, r.RecapEnd = bs, be
					changed = true
				}
			}
			if r.PreviewEnd == 0 && diag.Preview != nil {
				if r.EdOffset <= 0 || diag.Preview.Start >= r.EdEnd-2.0 {
					r.PreviewStart, r.PreviewEnd = diag.Preview.Start, diag.Preview.End
					changed = true
				} else if rep := redetectPreviewAfter(evs, r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
					r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
					changed = true
				}
			}
			if changed {
				results[epNum] = r
			}
			continue
		}
		if !need[epNum] {
			continue
		}
		var r detResult
		if diag.Op != nil && diag.Op.Confidence >= subHighConfThreshold {
			r.OpStart = diag.Op.Start
			r.OpEnd = diag.Op.End
			r.Source = "subtitle"
			r.Confidence = diag.Op.Confidence
		}
		if diag.Ed != nil && diag.Ed.Confidence >= subHighConfThreshold {
			r.EdOffset = diag.Ed.Start
			r.EdEnd = diag.Ed.End
			if r.Source == "" {
				r.Source = "subtitle"
				r.Confidence = diag.Ed.Confidence
			}
		}
		if diag.Recap != nil {
			r.RecapStart = diag.Recap.Start
			r.RecapEnd = diag.Recap.End
		}
		if diag.Preview != nil {
			r.PreviewStart = diag.Preview.Start
			r.PreviewEnd = diag.Preview.End
		}
		if r.EdOffset > 0 && r.PreviewStart > 0 && r.PreviewStart < r.EdEnd-2.0 {
			sctx := sagaCtx[sagaKeyFor(ep)]
			if rep := redetectPreviewAfter(eventsByEp[epNum], r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
				r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
			} else {
				r.PreviewStart, r.PreviewEnd = 0, 0
			}
		}
		if r.OpEnd > 0 || r.EdOffset > 0 || r.RecapEnd > 0 || r.PreviewEnd > 0 {
			if r.Source == "" {
				r.Source = "subtitle"
				r.Confidence = subStandaloneConf
			}
			results[epNum] = r
		}
		if !diag.NeedsFallback {
			delete(need, epNum)
			if r.EdOffset > 0 {
				audioRefine[epNum] = true
			}
		}
	}

	refineAudioResult := func(epNum int, r detResult) detResult {
		ep, ok := epByNum[epNum]
		if !ok {
			return r
		}
		evs := eventsByEp[epNum]
		sctx := sagaCtx[sagaKeyFor(ep)]
		if r.OpEnd > 0 && r.OpStart > 0 && r.OpStart <= 6.0 &&
			!hasDialogueBefore(evs, r.OpStart, sctx.OpRepeated[epNum], sctx.Profile) &&
			ValidOpWindow(0, r.OpEnd) {
			r.OpStart = 0
		}
		if r.OpEnd > 0 {
			diagOp := diags[epNum].Op
			opDiffers := diagOp == nil || diagOp.Confidence < subHighConfThreshold ||
				math.Abs(r.OpStart-diagOp.Start) > 0.5 || math.Abs(r.OpEnd-diagOp.End) > 0.5
			if r.RecapEnd == 0 || opDiffers {
				if recap := diagnoseRecapSegment(evs, &SegmentDiagnosis{Start: r.OpStart, End: r.OpEnd}, sctx.OpRepeated[epNum], ep.Title, sctx.Profile); recap != nil {
					r.RecapStart, r.RecapEnd = recap.Start, recap.End
				}
			}
			if r.RecapEnd > 0 {
				r.RecapStart, r.RecapEnd = bridgeOpRecap(evs, r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd, sctx.OpRepeated[epNum], sctx.Profile)
			}
		}
		if r.EdOffset > 0 && ep.Duration > 0 {
			if r.EdEnd > ep.Duration {
				r.EdEnd = ep.Duration
			}
		}
		if r.EdOffset > 0 && r.PreviewStart > 0 && r.PreviewStart < r.EdEnd-2.0 {
			if rep := redetectPreviewAfter(evs, r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
				r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
			} else {
				r.PreviewStart, r.PreviewEnd = 0, 0
			}
		}
		if r.EdOffset > 0 && r.PreviewEnd == 0 {
			if diagPrev := diags[epNum].Preview; diagPrev != nil && diagPrev.Start >= r.EdEnd-2.0 {
				r.PreviewStart, r.PreviewEnd = diagPrev.Start, diagPrev.End
			} else if rep := redetectPreviewAfter(evs, r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
				r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
			}
		}
		if r.EdOffset > 0 && ep.Duration > 0 {
			if r.PreviewStart > 0 && r.PreviewStart > r.EdEnd && r.PreviewStart-r.EdEnd <= 25.0 &&
				!hasDialogueBetween(evs, r.EdEnd, r.PreviewStart, sctx.EdRepeated[epNum], sctx.Profile) {
				r.EdEnd = r.PreviewStart
			} else if r.PreviewEnd == 0 && ep.Duration-r.EdEnd <= 20.0 &&
				!hasDialogueBetween(evs, r.EdEnd, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile) &&
				ValidEdWindow(r.EdOffset, ep.Duration, ep.Duration) {
				r.EdEnd = ep.Duration
			}
		}
		return r
	}

	// Paso 2: Audio (AnimeThemes → cross-episodio). Corre para episodios pendientes (`need`),
	// filas comunitarias (`aniskip`) y episodios cuyo ED provino solo de subtítulos
	// (`audioRefine`, p. ej. intros instrumentales del ED). Si fpcalc o el audio fallan,
	// se conservan los resultados de subtítulos de Paso 1.
	aniskipAudioPending := make(map[int]bool, len(aniskipOnly))
	for ep := range aniskipOnly {
		aniskipAudioPending[ep] = true
	}
	audioResolvedOp := make(map[int]bool)
	audioResolvedEd := make(map[int]bool)

	runMethodA := d.athClient != nil && malID > 0 && (len(need) > 0 || len(audioRefine) > 0 || len(aniskipAudioPending) > 0)
	runMethodB := len(episodes) >= 2 && (len(need) > 0 || len(audioRefine) > 0 || len(aniskipAudioPending) > 0)
	if ctx.Err() == nil && (runMethodA || runMethodB) {
		fpcalcBin, ferr := EnsureFpcalcBinary(ctx, d.cacheDir, d.logger)
		if ferr != nil {
			if len(results) == 0 && ctx.Err() == nil {
				d.logger.Error().Err(ferr).Msg("skipdetect: no se pudo asegurar el binario fpcalc")
				d.emit(mediaID, "error", "Error al descargar fpcalc: "+ferr.Error(), -1)
				return ferr
			}
			d.logger.Warn().Err(ferr).Msg("skipdetect: fpcalc no disponible; se guardan los resultados de subtítulos")
		} else {
			// Método A: AnimeThemes. Reemplaza filas aniskip y refina OP/ED de subtítulos.
			if ctx.Err() == nil && d.athClient != nil && malID > 0 {
				d.emit(mediaID, "matching", "Buscando openings/endings oficiales (AnimeThemes)...", -1)
				needA := make(map[int]bool, len(need)+len(audioRefine)+len(aniskipAudioPending))
				for ep := range need {
					needA[ep] = true
				}
				for ep := range audioRefine {
					needA[ep] = true
				}
				for ep := range aniskipAudioPending {
					needA[ep] = true
				}
				// Resolver audio/duración perezosamente SOLO para los episodios que Paso 2 va a huellar.
				d.ensureAudioProbed(ctx, episodes, needA)
				for _, ep := range episodes {
					epByNum[ep.EpisodeNumber] = ep
				}
				if ctx.Err() == nil {
					aResults := d.animeThemesScan(ctx, fpcalcBin, malID, episodes, needA)
					for ep, r := range aResults {
						if r.OpEnd > 0 {
							audioResolvedOp[ep] = true
						}
						if r.EdOffset > 0 {
							audioResolvedEd[ep] = true
						}
						epFile := epByNum[ep]
						if prev, hasPrev := results[ep]; hasPrev {
							r.RecapStart, r.RecapEnd = prev.RecapStart, prev.RecapEnd
							r.PreviewStart, r.PreviewEnd = prev.PreviewStart, prev.PreviewEnd
							if r.OpEnd <= 0 && prev.OpEnd > 0 {
								r.OpStart, r.OpEnd = prev.OpStart, prev.OpEnd
							}
							if r.EdOffset <= 0 && prev.EdOffset > 0 && !isAniskipEdInvalid(prev.EdOffset, prev.EdEnd, epFile.Duration, r.PreviewStart) {
								r.EdOffset, r.EdEnd = prev.EdOffset, prev.EdEnd
							}
						} else if row, hasRow := existing[ep]; hasRow && row.Source == "aniskip" {
							if r.RecapEnd <= 0 && row.RecapEnd > 0 && !isBogusAniskipRecap(r.OpStart, r.OpEnd, row.RecapStart, row.RecapEnd) {
								r.RecapStart, r.RecapEnd = row.RecapStart, row.RecapEnd
							}
							if r.PreviewEnd <= 0 && row.PreviewEnd > 0 {
								r.PreviewStart, r.PreviewEnd = row.PreviewStart, row.PreviewEnd
							}
						}
						refined := refineAudioResult(ep, r)
						results[ep] = refined
						if audioResolvedOp[ep] && audioResolvedEd[ep] {
							delete(need, ep)
							delete(audioRefine, ep)
							delete(aniskipAudioPending, ep)
						}
					}
				}
			}

			// Método B: cross-episodio sobre lo que quedó sin resolver por audio en `need`,
			// `audioRefine` y filas `aniskip` (audio real sobre el archivo supera a aniskip
			// y a ED solo de subtítulos).
			if ctx.Err() == nil && len(episodes) >= 2 && (len(need) > 0 || len(audioRefine) > 0 || len(aniskipAudioPending) > 0) {
				needB := make(map[int]bool, len(need)+len(audioRefine)+len(aniskipAudioPending))
				probeTargetsB := make(map[int]bool, len(need)+len(audioRefine)+len(aniskipAudioPending))
				addTargetB := func(ep int) {
					needB[ep] = true
					probeTargetsB[ep] = true
					for _, n := range neighborsOf(ep) {
						if _, ok := epByNum[n]; ok {
							probeTargetsB[n] = true
						}
					}
				}
				for ep := range need {
					addTargetB(ep)
				}
				for ep := range audioRefine {
					addTargetB(ep)
				}
				for ep := range aniskipAudioPending {
					addTargetB(ep)
				}
				d.ensureAudioProbed(ctx, episodes, probeTargetsB)
				for _, ep := range episodes {
					epByNum[ep.EpisodeNumber] = ep
				}
				if ctx.Err() == nil {
					bResults := d.crossEpisodeScan(ctx, fpcalcBin, mediaID, episodes, needB)
					for ep, r := range bResults {
						epFile := epByNum[ep]
						if audioResolvedOp[ep] || audioResolvedEd[ep] {
							base := results[ep]
							updated := false
							if !audioResolvedOp[ep] && r.OpEnd > 0 {
								base.OpStart, base.OpEnd = r.OpStart, r.OpEnd
								updated = true
							}
							if !audioResolvedEd[ep] && r.EdOffset > 0 {
								base.EdOffset, base.EdEnd = r.EdOffset, r.EdEnd
								updated = true
							}
							if updated {
								results[ep] = refineAudioResult(ep, base)
							}
							delete(need, ep)
							delete(audioRefine, ep)
							delete(aniskipAudioPending, ep)
							continue
						}
						if prev, hasPrev := results[ep]; hasPrev {
							r.RecapStart, r.RecapEnd = prev.RecapStart, prev.RecapEnd
							r.PreviewStart, r.PreviewEnd = prev.PreviewStart, prev.PreviewEnd
							if r.OpEnd <= 0 && prev.OpEnd > 0 && (aniskipOnly[ep] || (prev.Source == "subtitle" && prev.Confidence >= subHighConfThreshold)) {
								r.OpStart, r.OpEnd = prev.OpStart, prev.OpEnd
							}
							if r.EdOffset <= 0 && prev.EdOffset > 0 && (aniskipOnly[ep] || (prev.Source == "subtitle" && prev.Confidence >= subHighConfThreshold)) &&
								!isAniskipEdInvalid(prev.EdOffset, prev.EdEnd, epFile.Duration, r.PreviewStart) {
								r.EdOffset, r.EdEnd = prev.EdOffset, prev.EdEnd
							}
						} else if row, hasRow := existing[ep]; hasRow && row.Source == "aniskip" {
							if r.OpEnd <= 0 && row.OpEnd > 0 {
								r.OpStart, r.OpEnd = row.OpStart, row.OpEnd
							}
							if r.EdOffset <= 0 && row.EdOffset > 0 && !isAniskipEdInvalid(row.EdOffset, row.EdEnd, epFile.Duration, row.PreviewStart) {
								r.EdOffset, r.EdEnd = row.EdOffset, row.EdEnd
							}
							if r.RecapEnd <= 0 && row.RecapEnd > 0 && !isBogusAniskipRecap(r.OpStart, r.OpEnd, row.RecapStart, row.RecapEnd) {
								r.RecapStart, r.RecapEnd = row.RecapStart, row.RecapEnd
							}
							if r.PreviewEnd <= 0 && row.PreviewEnd > 0 {
								r.PreviewStart, r.PreviewEnd = row.PreviewStart, row.PreviewEnd
							}
						}
						refined := refineAudioResult(ep, r)
						results[ep] = refined
						if refined.OpEnd > 0 && refined.EdOffset > 0 {
							delete(need, ep)
						}
						delete(audioRefine, ep)
						delete(aniskipAudioPending, ep)
					}
				}
			}
		}
	}

	// Paso 3: Corroboración y fallback de subtítulos de baja confianza (p. ej. dialogue_gap).
	for epNum, diag := range diags {
		if r, has := results[epNum]; has {
			if r.Source != "subtitle" && r.OpEnd > 0 && diag.Op != nil &&
				overlapFraction(r.OpStart, r.OpEnd, diag.Op.Start, diag.Op.End) >= 0.70 {
				r.Confidence = capConf(r.Confidence + subOverlapBoost)
			}
			if need[epNum] {
				hadHighConfOrAudio := r.Source != "subtitle" || ((r.OpEnd > 0 || r.EdOffset > 0) && r.Confidence >= subHighConfThreshold)
				filledLowConfOpEd := false
				lowConf := 0.0
				if r.OpEnd <= 0 && diag.Op != nil && ValidOpWindow(diag.Op.Start, diag.Op.End) {
					r.OpStart, r.OpEnd = diag.Op.Start, diag.Op.End
					if diag.Op.Confidence < subHighConfThreshold {
						filledLowConfOpEd = true
						if diag.Op.Confidence > lowConf {
							lowConf = diag.Op.Confidence
						}
					}
					if diag.Op.Confidence > r.Confidence || r.Confidence == 0 {
						r.Confidence = diag.Op.Confidence
					}
				}
				if r.EdOffset <= 0 && diag.Ed != nil && ValidEdWindow(diag.Ed.Start, diag.Ed.End, diag.Duration) {
					r.EdOffset, r.EdEnd = diag.Ed.Start, diag.Ed.End
					if diag.Ed.Confidence < subHighConfThreshold {
						filledLowConfOpEd = true
						if diag.Ed.Confidence > lowConf {
							lowConf = diag.Ed.Confidence
						}
					}
					if r.Confidence == 0 {
						r.Confidence = diag.Ed.Confidence
					}
				}
				if !hadHighConfOrAudio && filledLowConfOpEd {
					r.Source = "heuristic"
					if lowConf > 0 {
						r.Confidence = lowConf
					}
				}
				if r.RecapEnd <= 0 && diag.Recap != nil {
					r.RecapStart, r.RecapEnd = diag.Recap.Start, diag.Recap.End
				}
				if r.PreviewEnd <= 0 && diag.Preview != nil {
					r.PreviewStart, r.PreviewEnd = diag.Preview.Start, diag.Preview.End
				}
			}
			if r.OpEnd > 0 && r.RecapEnd > 0 {
				if ep, ok := epByNum[epNum]; ok {
					sctx := sagaCtx[sagaKeyFor(ep)]
					r.RecapStart, r.RecapEnd = bridgeOpRecap(eventsByEp[epNum], r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd, sctx.OpRepeated[epNum], sctx.Profile)
				} else {
					r.RecapStart, r.RecapEnd = normalizeOpRecapOverlap(r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd)
				}
			}
			if r.EdOffset > 0 && r.PreviewStart > 0 && r.PreviewStart < r.EdEnd-2.0 {
				if ep, ok := epByNum[epNum]; ok {
					sctx := sagaCtx[sagaKeyFor(ep)]
					if rep := redetectPreviewAfter(eventsByEp[epNum], r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
						r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
					} else {
						r.PreviewStart, r.PreviewEnd = 0, 0
					}
				} else {
					r.PreviewStart, r.PreviewEnd = 0, 0
				}
			}
			results[epNum] = r
			continue
		}
		if !need[epNum] {
			continue
		}
		var r detResult
		if diag.Op != nil && ValidOpWindow(diag.Op.Start, diag.Op.End) {
			r.OpStart, r.OpEnd = diag.Op.Start, diag.Op.End
			r.Confidence = diag.Op.Confidence
		}
		if diag.Ed != nil && ValidEdWindow(diag.Ed.Start, diag.Ed.End, diag.Duration) {
			r.EdOffset, r.EdEnd = diag.Ed.Start, diag.Ed.End
			if r.Confidence == 0 {
				r.Confidence = diag.Ed.Confidence
			}
		}
		if diag.Recap != nil {
			r.RecapStart, r.RecapEnd = diag.Recap.Start, diag.Recap.End
		}
		if diag.Preview != nil {
			r.PreviewStart, r.PreviewEnd = diag.Preview.Start, diag.Preview.End
		}
		if r.OpEnd > 0 && r.RecapEnd > 0 {
			if ep, ok := epByNum[epNum]; ok {
				sctx := sagaCtx[sagaKeyFor(ep)]
				r.RecapStart, r.RecapEnd = bridgeOpRecap(eventsByEp[epNum], r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd, sctx.OpRepeated[epNum], sctx.Profile)
			} else {
				r.RecapStart, r.RecapEnd = normalizeOpRecapOverlap(r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd)
			}
		}
		if r.EdOffset > 0 && r.PreviewStart > 0 && r.PreviewStart < r.EdEnd-2.0 {
			if ep, ok := epByNum[epNum]; ok {
				sctx := sagaCtx[sagaKeyFor(ep)]
				if rep := redetectPreviewAfter(eventsByEp[epNum], r.EdEnd-2.0, ep.Duration, sctx.EdRepeated[epNum], sctx.Profile); rep != nil {
					r.PreviewStart, r.PreviewEnd = rep.Start, rep.End
				} else {
					r.PreviewStart, r.PreviewEnd = 0, 0
				}
			} else {
				r.PreviewStart, r.PreviewEnd = 0, 0
			}
		}
		if r.OpEnd > 0 || r.EdOffset > 0 || r.RecapEnd > 0 || r.PreviewEnd > 0 {
			hasHighConfSub := (r.OpEnd > 0 && diag.Op != nil && diag.Op.Confidence >= subHighConfThreshold) ||
				(r.EdOffset > 0 && diag.Ed != nil && diag.Ed.Confidence >= subHighConfThreshold)
			if (r.OpEnd > 0 || r.EdOffset > 0) && !hasHighConfSub {
				r.Source = "heuristic"
			} else {
				r.Source = "subtitle"
			}
			if r.Confidence == 0 {
				r.Confidence = subStandaloneConf
			}
			results[epNum] = r
		}
	}

	rows := d.buildRowsWithEpisodes(mediaID, results, existing, epByNum)
	if len(rows) > 0 {
		if err := d.db.Gorm().Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "media_id"}, {Name: "episode_number"}},
			DoUpdates: clause.AssignmentColumns([]string{"op_start", "op_end", "ed_offset", "ed_end", "recap_start", "recap_end", "preview_start", "preview_end", "source", "confidence"}),
		}).Create(&rows).Error; err != nil {
			d.logger.Error().Err(err).Msg("skipdetect: fallo al guardar skip times detectados")
			d.emit(mediaID, "error", "Error al guardar los resultados en la base de datos.", -1)
			return err
		}
		if d.onSeriesUpdated != nil {
			d.onSeriesUpdated(mediaID)
		}
		if d.ws != nil {
			d.ws.SendEvent(events.InvalidateQueries, map[string]any{"queryKeys": []string{"skip-times"}})
		}
	}

	if err := ctx.Err(); err != nil {
		d.logger.Warn().Err(err).Int("mediaId", mediaID).Int("savedRows", len(rows)).
			Msg("skipdetect: escaneo interrumpido por contexto; progreso parcial guardado")
		d.emit(mediaID, "error", fmt.Sprintf("Escaneo interrumpido (%d episodios guardados); se reanudará en el próximo intento.", len(rows)), -1)
		return err
	}

	if d.ws != nil && len(rows) == 0 {
		d.ws.SendEvent(events.InvalidateQueries, map[string]any{"queryKeys": []string{"skip-times"}})
	}
	d.emit(mediaID, "done", fmt.Sprintf("Escaneo completado. Se detectaron marcas para %d episodios.", len(rows)), 100)
	return nil
}

// DiagnoseSeries ejecuta el diagnóstico de skips desde subtítulos (dry-run, sin
// escribir en DB ni correr fpcalc). Si episodeNumber > 0 devuelve solo ese episodio.
func (d *Detector) DiagnoseSeries(ctx context.Context, mediaID int, episodeNumber int) ([]EpisodeDiagnosis, error) {
	episodes, _, err := d.loadEpisodesWithOptions(ctx, mediaID, false)
	if err != nil {
		return nil, err
	}
	if len(episodes) == 0 {
		return nil, nil
	}

	diags := d.diagnoseEpisodes(ctx, episodes)

	out := make([]EpisodeDiagnosis, 0, len(episodes))
	for _, ep := range episodes {
		if episodeNumber > 0 && ep.EpisodeNumber != episodeNumber {
			continue
		}
		if diag, ok := diags[ep.EpisodeNumber]; ok {
			out = append(out, diag)
		}
	}
	if episodeNumber > 0 && len(out) == 0 {
		return nil, fmt.Errorf("episode %d not found for media %d", episodeNumber, mediaID)
	}
	return out, nil
}

func (d *Detector) diagnoseEpisodes(ctx context.Context, episodes []episodeFile) map[int]EpisodeDiagnosis {
	diags, _, _ := d.diagnoseEpisodesWithContext(ctx, episodes)
	return diags
}

const (
	subCacheSchemaVersion     = 1
	subLoadWorkers            = 4
	maxCompletedSamplePerSaga = 4
	paso1DriveBudgetFraction  = 0.40
	paso1DriveMaxBudget       = 10 * time.Minute
	paso1DriveEarlyStopMinEps = 12
)

type cachedSubtitles struct {
	Version int           `json:"version"`
	Source  SubSourceInfo `json:"source"`
	Events  []SubEvent    `json:"events"`
}

func computeSubtitleCacheKey(ep episodeFile) (string, bool) {
	if ep.Path == "" {
		return "", false
	}
	if isDrivePath(ep.Path) {
		payload := fmt.Sprintf("v%d|gdrive|%s|%d|%d|%s", subCacheSchemaVersion, ep.Path, ep.FileSize, ep.FileModTime, ep.FileHash)
		sum := sha256.Sum256([]byte(payload))
		return hex.EncodeToString(sum[:]), true
	}
	if fi, err := os.Stat(ep.Path); err == nil {
		absPath, err := filepath.Abs(ep.Path)
		if err != nil {
			absPath = filepath.Clean(ep.Path)
		}
		payload := fmt.Sprintf("v%d|local|%s|%d|%d", subCacheSchemaVersion, absPath, fi.Size(), fi.ModTime().UnixNano())
		sum := sha256.Sum256([]byte(payload))
		return hex.EncodeToString(sum[:]), true
	}
	payload := fmt.Sprintf("v%d|path|%s|%d|%d|%s", subCacheSchemaVersion, ep.Path, ep.FileSize, ep.FileModTime, ep.FileHash)
	sum := sha256.Sum256([]byte(payload))
	return hex.EncodeToString(sum[:]), true
}

func getCachedSubtitles(cacheDir, key string) (*cachedSubtitles, bool) {
	if cacheDir == "" || key == "" {
		return nil, false
	}
	p := filepath.Join(cacheDir, "skipdetect", "subs", key+".json")
	data, err := os.ReadFile(p)
	if err != nil {
		return nil, false
	}
	var res cachedSubtitles
	if err := json.Unmarshal(data, &res); err != nil {
		_ = os.Remove(p)
		return nil, false
	}
	if res.Version != subCacheSchemaVersion || len(res.Events) == 0 {
		return nil, false
	}
	return &res, true
}

func putCachedSubtitles(cacheDir, key string, entry *cachedSubtitles) error {
	if cacheDir == "" || key == "" || entry == nil || len(entry.Events) == 0 {
		return nil
	}
	dir := filepath.Join(cacheDir, "skipdetect", "subs")
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	data, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	dest := filepath.Join(dir, key+".json")
	tmp := filepath.Join(dir, fmt.Sprintf("%s.tmp.%d", key, time.Now().UnixNano()))
	if err := os.WriteFile(tmp, data, 0644); err != nil {
		return err
	}
	_ = os.Remove(dest)
	if err := os.Rename(tmp, dest); err != nil {
		_ = os.Remove(tmp)
		if _, statErr := os.Stat(dest); statErr == nil {
			return nil
		}
		return err
	}
	return nil
}

// selectEpisodesForSubtitleDiag filtra la lista de episodios para Paso 1: incluye
// todos los episodios activos (need/aniskipOnly/animethemesEnrich) más hasta
// maxCompletedSamplePerSaga episodios ya completos por saga solo cuando esa saga
// tiene episodios activos que requieren contexto de perfil/letras.
func selectEpisodesForSubtitleDiag(episodes []episodeFile, active map[int]bool) []episodeFile {
	if len(episodes) == 0 {
		return nil
	}
	sagaOf := func(ep episodeFile) string {
		if k := strings.TrimSpace(ep.SagaKey); k != "" {
			return k
		}
		return "default"
	}

	sagaHasActive := make(map[string]bool)
	completedBySaga := make(map[string][]episodeFile)
	selected := make(map[int]bool, len(active))

	for _, ep := range episodes {
		sk := sagaOf(ep)
		if active[ep.EpisodeNumber] {
			sagaHasActive[sk] = true
			selected[ep.EpisodeNumber] = true
		} else {
			completedBySaga[sk] = append(completedBySaga[sk], ep)
		}
	}

	for sk, completed := range completedBySaga {
		if !sagaHasActive[sk] || len(completed) == 0 {
			continue
		}
		if len(completed) <= maxCompletedSamplePerSaga {
			for _, ep := range completed {
				selected[ep.EpisodeNumber] = true
			}
			continue
		}
		// Muestra distribuida uniformemente a lo largo de la saga.
		step := float64(len(completed)-1) / float64(maxCompletedSamplePerSaga-1)
		for i := 0; i < maxCompletedSamplePerSaga; i++ {
			idx := int(math.Round(float64(i) * step))
			if idx >= len(completed) {
				idx = len(completed) - 1
			}
			selected[completed[idx].EpisodeNumber] = true
		}
	}

	out := make([]episodeFile, 0, len(selected))
	for _, ep := range episodes {
		if selected[ep.EpisodeNumber] {
			out = append(out, ep)
		}
	}
	return out
}

const (
	aniskipSubOpAlignTolSec = 6.0
	aniskipSubEdAlignTolSec = 10.0
	aniskipMaxOpDurSec      = 110.0
	aniskipMaxEdDurSec      = 120.0
)

func shouldSubOpSupersedeAniskip(curStart, curEnd, subStart, subEnd float64) bool {
	if curEnd <= 0 || !ValidOpWindow(curStart, curEnd) {
		return true
	}
	if curEnd-curStart > aniskipMaxOpDurSec {
		return true
	}
	return math.Abs(curStart-subStart) > aniskipSubOpAlignTolSec ||
		math.Abs(curEnd-subEnd) > aniskipSubOpAlignTolSec
}

func shouldSubEdSupersedeAniskip(curStart, curEnd, subStart, subEnd, epDur, previewStart float64) bool {
	if isAniskipEdInvalid(curStart, curEnd, epDur, previewStart) {
		return true
	}
	if curEnd-curStart > aniskipMaxEdDurSec {
		return true
	}
	return math.Abs(curStart-subStart) > aniskipSubEdAlignTolSec ||
		math.Abs(curEnd-subEnd) > aniskipSubEdAlignTolSec
}

func canSupersedeAniskip(r detResult) bool {
	switch r.Source {
	case "animethemes", "fpcross":
		return r.OpEnd > 0 || r.EdOffset > 0
	case "subtitle":
		return r.Confidence >= subHighConfThreshold && (r.OpEnd > 0 || r.EdOffset > 0)
	default:
		return false
	}
}

func isAniskipEdInvalid(edOffset, edEnd, epDur, previewStart float64) bool {
	if edOffset <= 0 {
		return true
	}
	if epDur > 0 {
		if edOffset >= epDur || edEnd > epDur+15.0 {
			return true
		}
	}
	if previewStart > 0 && edEnd > previewStart+2.0 {
		return true
	}
	return false
}

// isBogusAniskipRecap descarta recaps comunitarios falsos a mitad del episodio
// (ej. DBS E001 143.33–233.33s tras OP que acaba en ~85s) o excesivamente largos.
func isBogusAniskipRecap(opStart, opEnd, recapStart, recapEnd float64) bool {
	if recapEnd <= recapStart || recapEnd <= 0 {
		return false
	}
	if recapStart > 300.0 || recapEnd-recapStart > 240.0 {
		return true
	}
	if opEnd > opStart && opEnd > 0 && recapStart-opEnd > 45.0 {
		return true
	}
	return false
}

func redetectPreviewAfter(evs []SubEvent, minStart, dur float64, edRepeated map[string]bool, profile SagaSkipProfile) *SegmentDiagnosis {
	if len(evs) == 0 {
		return nil
	}
	filtered := make([]SubEvent, 0, len(evs))
	for _, e := range evs {
		if e.Start >= minStart {
			filtered = append(filtered, e)
		}
	}
	if len(filtered) == 0 {
		return nil
	}
	rep := diagnosePreviewSegment(filtered, dur, edRepeated, profile)
	if rep != nil && rep.Start < minStart {
		return nil
	}
	return rep
}

func (d *Detector) loadEpisodeSubtitlesCached(ctx context.Context, ep episodeFile, localMu *sync.Mutex, onDemandUsed *int) ([]SubEvent, SubSourceInfo) {
	key, keyOK := computeSubtitleCacheKey(ep)
	if d.cacheDir != "" && keyOK {
		if cached, ok := getCachedSubtitles(d.cacheDir, key); ok {
			return cached.Events, cached.Source
		}
	}
	if ctx.Err() != nil {
		return nil, SubSourceInfo{Origin: "none"}
	}

	var evs []SubEvent
	var src SubSourceInfo
	if isDrivePath(ep.Path) || d.fileCacher == nil {
		evs, src = d.loadEpisodeSubtitles(ctx, ep, nil)
	} else {
		localMu.Lock()
		evs, src = d.loadEpisodeSubtitles(ctx, ep, onDemandUsed)
		localMu.Unlock()
	}

	if ctx.Err() == nil && d.cacheDir != "" && keyOK && len(evs) > 0 {
		_ = putCachedSubtitles(d.cacheDir, key, &cachedSubtitles{
			Version: subCacheSchemaVersion,
			Source:  src,
			Events:  evs,
		})
	}
	return evs, src
}

func paso1DriveContext(ctx context.Context) (context.Context, context.CancelFunc) {
	budget := paso1DriveMaxBudget
	if deadline, ok := ctx.Deadline(); ok {
		rem := time.Until(deadline)
		if rem <= 0 {
			return context.WithCancel(ctx)
		}
		if scaled := time.Duration(float64(rem) * paso1DriveBudgetFraction); scaled < budget {
			budget = scaled
		}
		if budget <= 0 {
			budget = time.Millisecond
		}
	}
	return context.WithTimeout(ctx, budget)
}

// loadLocalCachedSubtitles intenta cargar subtítulos únicamente desde disco local
// (JSON en skipdetect/subs, extsubs o caché de subs ya extraídos), sin I/O de Drive ni MKV.
func (d *Detector) loadLocalCachedSubtitles(ep episodeFile) ([]SubEvent, SubSourceInfo, bool) {
	key, keyOK := computeSubtitleCacheKey(ep)
	if d.cacheDir != "" && keyOK {
		if cached, ok := getCachedSubtitles(d.cacheDir, key); ok {
			return cached.Events, cached.Source, true
		}
	}
	if d.cacheDir == "" {
		return nil, SubSourceInfo{Origin: "none"}, false
	}

	if evs, info, ok := d.loadDiskSubtitlesOnly(ep); ok {
		if keyOK && len(evs) > 0 {
			_ = putCachedSubtitles(d.cacheDir, key, &cachedSubtitles{
				Version: subCacheSchemaVersion,
				Source:  info,
				Events:  evs,
			})
		}
		return evs, info, true
	}
	return nil, SubSourceInfo{Origin: "none"}, false
}

func driveSeriesHasHighConfSubtitleOpEd(episodes []episodeFile, loaded []bool, eventsByEp map[int][]SubEvent, sourcesByEp map[int]SubSourceInfo) (driveNonEmpty int, hasHighConf bool) {
	loadedEps := make([]episodeFile, 0, len(episodes))
	driveLoaded := make(map[int]bool)
	for i, ep := range episodes {
		if !loaded[i] {
			continue
		}
		loadedEps = append(loadedEps, ep)
		if isDrivePath(ep.Path) && len(eventsByEp[ep.EpisodeNumber]) > 0 {
			driveNonEmpty++
			driveLoaded[ep.EpisodeNumber] = true
		}
	}
	if driveNonEmpty < paso1DriveEarlyStopMinEps {
		return driveNonEmpty, false
	}
	diags, _ := diagnoseSeriesSubtitlesWithContext(loadedEps, eventsByEp, sourcesByEp)
	for epNum := range driveLoaded {
		diag, ok := diags[epNum]
		if !ok {
			continue
		}
		if (diag.Op != nil && diag.Op.Confidence >= subHighConfThreshold) ||
			(diag.Ed != nil && diag.Ed.Confidence >= subHighConfThreshold) {
			return driveNonEmpty, true
		}
	}
	return driveNonEmpty, false
}

func (d *Detector) diagnoseEpisodesWithContext(ctx context.Context, episodes []episodeFile) (map[int]EpisodeDiagnosis, map[int][]SubEvent, map[string]sagaDiagContext) {
	eventsByEp := make(map[int][]SubEvent, len(episodes))
	sourcesByEp := make(map[int]SubSourceInfo, len(episodes))
	if len(episodes) == 0 {
		return map[int]EpisodeDiagnosis{}, eventsByEp, map[string]sagaDiagContext{}
	}

	loaded := make([]bool, len(episodes))
	var resMu sync.Mutex
	var localMu sync.Mutex
	onDemandUsed := 0

	// Fase 1a: cargar primero todo lo ya cacheado en disco local (cero I/O de Drive).
	var localRemaining []int
	var remoteDriveRemaining []int
	for i, ep := range episodes {
		if ctx.Err() != nil {
			break
		}
		if evs, src, ok := d.loadLocalCachedSubtitles(ep); ok {
			eventsByEp[ep.EpisodeNumber] = evs
			sourcesByEp[ep.EpisodeNumber] = src
			loaded[i] = true
			continue
		}
		if isDrivePath(ep.Path) {
			remoteDriveRemaining = append(remoteDriveRemaining, i)
		} else {
			localRemaining = append(localRemaining, i)
		}
	}

	runBatch := func(batchCtx context.Context, indices []int) {
		if len(indices) == 0 || batchCtx.Err() != nil {
			return
		}
		workers := subLoadWorkers
		if len(indices) < workers {
			workers = len(indices)
		}
		jobs := make(chan int, len(indices))
		for _, idx := range indices {
			jobs <- idx
		}
		close(jobs)

		var wg sync.WaitGroup
		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for idx := range jobs {
					if batchCtx.Err() != nil {
						return
					}
					ep := episodes[idx]
					evs, src := d.loadEpisodeSubtitlesCached(batchCtx, ep, &localMu, &onDemandUsed)
					if batchCtx.Err() != nil && len(evs) == 0 {
						return
					}
					resMu.Lock()
					eventsByEp[ep.EpisodeNumber] = evs
					sourcesByEp[ep.EpisodeNumber] = src
					loaded[idx] = true
					resMu.Unlock()
				}
			}()
		}
		wg.Wait()
	}

	// Archivos locales (sin early-stop ni tope de Drive: son rápidos y se escanean completos).
	runBatch(ctx, localRemaining)

	// Fase 1b: lecturas MKV remotas en Drive bajo presupuesto acotado + early-stop si
	// los subtítulos de la serie no contienen letras OP/ED de alta confianza.
	if len(remoteDriveRemaining) > 0 && ctx.Err() == nil {
		earlyStopDecided := false
		shouldStop := false
		if driveNonEmpty, hasHighConf := driveSeriesHasHighConfSubtitleOpEd(episodes, loaded, eventsByEp, sourcesByEp); driveNonEmpty >= paso1DriveEarlyStopMinEps {
			if !hasHighConf {
				shouldStop = true
				if d.logger != nil {
					d.logger.Info().Int("checkedDriveEps", driveNonEmpty).Int("skippedRemoteDriveEps", len(remoteDriveRemaining)).
						Msg("skipdetect: Paso 1 Drive early-stop desde caché (0 OP/ED de alta confianza en subtítulos); pasando a Paso 2")
				}
			} else {
				earlyStopDecided = true
			}
		}

		if !shouldStop {
			driveCtx, driveCancel := paso1DriveContext(ctx)
			defer driveCancel()

			for start := 0; start < len(remoteDriveRemaining); start += subLoadWorkers {
				if driveCtx.Err() != nil || ctx.Err() != nil {
					if ctx.Err() == nil && d.logger != nil {
						d.logger.Info().Int("remainingRemoteDriveEps", len(remoteDriveRemaining)-start).
							Msg("skipdetect: Paso 1 Drive alcanzó su presupuesto de tiempo; reservando resto del contexto para Paso 2")
					}
					break
				}
				end := start + subLoadWorkers
				if end > len(remoteDriveRemaining) {
					end = len(remoteDriveRemaining)
				}
				runBatch(driveCtx, remoteDriveRemaining[start:end])

				if !earlyStopDecided && end < len(remoteDriveRemaining) {
					if driveNonEmpty, hasHighConf := driveSeriesHasHighConfSubtitleOpEd(episodes, loaded, eventsByEp, sourcesByEp); driveNonEmpty >= paso1DriveEarlyStopMinEps {
						if !hasHighConf {
							if d.logger != nil {
								d.logger.Info().Int("checkedDriveEps", driveNonEmpty).Int("skippedRemoteDriveEps", len(remoteDriveRemaining)-end).
									Msg("skipdetect: Paso 1 Drive early-stop (0 OP/ED de alta confianza tras muestra); pasando a Paso 2")
							}
							break
						}
						earlyStopDecided = true
					}
				}
			}
		}
	}

	loadedEpisodes := make([]episodeFile, 0, len(episodes))
	for i, ep := range episodes {
		if loaded[i] {
			loadedEpisodes = append(loadedEpisodes, ep)
		}
	}
	if len(loadedEpisodes) == 0 {
		return map[int]EpisodeDiagnosis{}, eventsByEp, map[string]sagaDiagContext{}
	}

	diags, sagaCtx := diagnoseSeriesSubtitlesWithContext(loadedEpisodes, eventsByEp, sourcesByEp)

	if d.llmRefiner != nil {
		for epNum, diag := range diags {
			if ctx.Err() != nil {
				break
			}
			if !diag.NeedsFallback || len(eventsByEp[epNum]) == 0 {
				continue
			}
			if refined, err := d.llmRefiner.Refine(ctx, diag, eventsByEp[epNum]); err == nil && refined != nil {
				diags[epNum] = *refined
			}
		}
	}
	return diags, eventsByEp, sagaCtx
}

// loadEpisodes carga los episodios locales de la serie resolviendo duración/audio solo
// desde TechnicalInfo o caché local (sin ffprobe secuencial sobre Drive); el probing de
// audio/duración faltante se difiere perezosamente al Paso 2 para los episodios que lo necesiten.
func (d *Detector) loadEpisodes(ctx context.Context, mediaID int) ([]episodeFile, int, error) {
	return d.loadEpisodesWithOptions(ctx, mediaID, false)
}

func japaneseAudioIndexFromTechInfo(streams []*dto.AudioStreamInfo) int {
	for aIdx, as := range streams {
		if as != nil && japaneseLangTags[strings.ToLower(strings.TrimSpace(as.Language))] {
			return aIdx
		}
	}
	for aIdx, as := range streams {
		if as != nil && isJapaneseAudioTitle(as.Title) {
			return aIdx
		}
	}
	return -1
}

func japaneseAudioIndexFromMediaInfo(audios []videofile.Audio) int {
	for aIdx, as := range audios {
		if as.Language != nil && japaneseLangTags[strings.ToLower(strings.TrimSpace(*as.Language))] {
			return aIdx
		}
	}
	for aIdx, as := range audios {
		if as.Title != nil && isJapaneseAudioTitle(*as.Title) {
			return aIdx
		}
	}
	return -1
}

func parseDriveFileIDAndExt(p string) (fileID, ext string) {
	clean := strings.TrimPrefix(p, "gdrive://")
	parts := strings.Split(clean, "/")
	if len(parts) > 0 {
		fileID = parts[0]
	}
	ext = ".mkv"
	if len(parts) > 1 && parts[len(parts)-1] != "" {
		if e := strings.ToLower(filepath.Ext(parts[len(parts)-1])); e != "" {
			ext = e
		}
	}
	return fileID, ext
}

func md5Hex(s string) string {
	sum := md5.Sum([]byte(s))
	return hex.EncodeToString(sum[:])
}

func driveCanonicalLoopbackURL(fileID, ext, revision string) string {
	q := url.Values{}
	q.Set("fileId", fileID)
	q.Set("ext", ext)
	if revision != "" {
		q.Set("revision", revision)
	}
	return "http://127.0.0.1:43211/api/v1/drive/play?" + q.Encode()
}

// lookupCachedMediaInfo busca MediaInfo ya cacheado en mediastream_mediainfo sin hacer I/O de red.
// Soporta URLs de loopback resueltas (ignorando el token efímero `internal=`) y rutas gdrive://
// reconstruyendo la URL canónica con y sin revisión.
func (d *Detector) lookupCachedMediaInfo(lf *dto.LocalFile, resolvedInput string) *videofile.MediaInfo {
	if d.fileCacher == nil {
		return nil
	}
	candidates := make([]string, 0, 3)
	addCand := func(raw string) {
		if raw == "" {
			return
		}
		for _, c := range candidates {
			if c == raw {
				return
			}
		}
		candidates = append(candidates, raw)
	}

	if resolvedInput != "" && (strings.HasPrefix(resolvedInput, "http://") || strings.HasPrefix(resolvedInput, "https://")) {
		addCand(resolvedInput)
	}
	if lf != nil && lf.Path != "" {
		if isDrivePath(lf.Path) {
			fileID, ext := parseDriveFileIDAndExt(lf.Path)
			if fileID != "" {
				if lf.FileHash != "" && lf.FileModTime > 0 && lf.FileSize > 0 {
					rev := md5Hex(fmt.Sprintf("%s:%s:%d", lf.FileHash, time.Unix(lf.FileModTime, 0).UTC().Format(time.RFC3339Nano), lf.FileSize))
					addCand(driveCanonicalLoopbackURL(fileID, ext, rev))
				}
				addCand(driveCanonicalLoopbackURL(fileID, ext, ""))
			}
		} else {
			addCand(lf.Path)
		}
	}

	bucket := filecache.NewBucket(videofile.MediaInfoBucketName, 30*24*time.Hour)
	for _, cand := range candidates {
		hash, err := videofile.GetHashFromPath(cand)
		if err != nil || hash == "" {
			continue
		}
		var cachedMI *videofile.MediaInfo
		if ok, _ := d.fileCacher.Get(bucket, hash, &cachedMI); ok && cachedMI != nil {
			return cachedMI
		}
	}
	return nil
}

// persistProbedTechnicalInfo guarda de forma segura la duración y streams de audio/video
// obtenidos por ffprobe en local_file.technical_info sin pisar otros campos ni archivos modificados.
func (d *Detector) persistProbedTechnicalInfo(ctx context.Context, ep *episodeFile, probed *ffprobe.ProbeData) {
	if d.db == nil || ep == nil || ep.localFile == nil || probed == nil {
		return
	}
	lf := ep.localFile.Clone()
	tech := &dto.FileTechnicalInfo{}
	if lf.TechnicalInfo != nil {
		*tech = *lf.TechnicalInfo
	}
	changed := false
	if probed.Format != nil {
		if probed.Format.DurationSeconds > 0 {
			dur := time.Duration(probed.Format.DurationSeconds * float64(time.Second))
			if tech.Duration != dur {
				tech.Duration = dur
				changed = true
			}
		}
		if tech.Format == "" && probed.Format.FormatName != "" {
			tech.Format = probed.Format.FormatName
			changed = true
		}
	}
	var audioStreams []*dto.AudioStreamInfo
	var videoStream *dto.VideoStreamInfo
	for _, s := range probed.Streams {
		if s == nil {
			continue
		}
		switch s.CodecType {
		case "audio":
			audioStreams = append(audioStreams, &dto.AudioStreamInfo{
				Codec:    s.CodecName,
				Language: strings.TrimSpace(s.Tags.Language),
				Title:    strings.TrimSpace(s.Tags.Title),
			})
		case "video":
			if videoStream == nil && s.CodecName != "" {
				videoStream = &dto.VideoStreamInfo{
					Codec:     s.CodecName,
					Profile:   s.Profile,
					Width:     s.Width,
					Height:    s.Height,
					FrameRate: s.AvgFrameRate,
				}
			}
		}
	}
	if len(audioStreams) > 0 && len(tech.AudioStreams) == 0 {
		tech.AudioStreams = audioStreams
		changed = true
	}
	if videoStream != nil && tech.VideoStream == nil {
		tech.VideoStream = videoStream
		changed = true
	}
	if !tech.ProbeVerified && (len(audioStreams) > 0 || (probed.Format != nil && probed.Format.DurationSeconds > 0)) {
		tech.ProbeVerified = true
		changed = true
	}
	if !changed {
		return
	}
	lf.TechnicalInfo = tech
	saveCtx := ctx
	if saveCtx.Err() != nil {
		saveCtx = context.Background()
	}
	if updated, err := db.UpdateLocalFileProbe(saveCtx, d.db, lf); err == nil && updated {
		ep.localFile = lf
	}
}

// cachedFingerprintAudioIdx comprueba si ya existe una huella OP cacheada en disco para
// este episodio, evitando un ffprobe redundante sobre Drive cuando solo falta AudioStreams.
func (d *Detector) cachedFingerprintAudioIdx(ep *episodeFile) (int, bool) {
	if d.cacheDir == "" || ep == nil || ep.Path == "" || ep.Duration <= 0 {
		return -1, false
	}
	audioCandidates := make([]int, 0, 4)
	if ep.AudioIdx >= 0 {
		audioCandidates = append(audioCandidates, ep.AudioIdx)
		for _, fallback := range []int{0, 1, 2, -1} {
			if fallback != ep.AudioIdx {
				audioCandidates = append(audioCandidates, fallback)
			}
		}
	} else {
		audioCandidates = append(audioCandidates, 0, 1, 2, -1)
	}

	chunk := chunkLenFor(ep.Duration)
	lenCandidates := []float64{chunk}
	if athEpisodeProbeSec != chunk {
		lenCandidates = append(lenCandidates, athEpisodeProbeSec)
	}

	for _, lengthSec := range lenCandidates {
		for _, idx := range audioCandidates {
			key, err := ComputeFingerprintCacheKey(ep.Path, 0, lengthSec, idx)
			if err != nil {
				continue
			}
			if _, ok := GetCachedFingerprint(d.cacheDir, key); ok {
				return idx, true
			}
		}
	}
	return -1, false
}

// ensureAudioProbed resuelve Input, duración y track de audio japonés perezosamente SOLO
// para los episodios en targetEps que Paso 2 realmente necesita huellar.
func (d *Detector) ensureAudioProbed(ctx context.Context, episodes []episodeFile, targetEps map[int]bool) {
	for i := range episodes {
		if ctx.Err() != nil {
			return
		}
		ep := &episodes[i]
		if !targetEps[ep.EpisodeNumber] {
			continue
		}
		if ep.Input == "" || (isDrivePath(ep.Path) && ep.Input == ep.Path) {
			ep.Input = d.ffmpegInput(ep.Path)
		}
		if ep.HasDuration && ep.HasAudioInfo {
			continue
		}
		if cachedMI := d.lookupCachedMediaInfo(ep.localFile, ep.Input); cachedMI != nil {
			if !ep.HasDuration && cachedMI.Duration > 0 {
				ep.Duration = float64(cachedMI.Duration)
				ep.HasDuration = true
			}
			if !ep.HasAudioInfo && len(cachedMI.Audios) > 0 {
				ep.AudioIdx = japaneseAudioIndexFromMediaInfo(cachedMI.Audios)
				ep.HasAudioInfo = true
			}
		}
		if ep.HasDuration && ep.HasAudioInfo {
			continue
		}
		if ep.HasDuration && !ep.HasAudioInfo {
			if cachedIdx, ok := d.cachedFingerprintAudioIdx(ep); ok {
				ep.AudioIdx = cachedIdx
				ep.HasAudioInfo = true
				continue
			}
		}
		probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		probed, perr := d.probeURL(probeCtx, ep.inputPath())
		cancel()
		if perr == nil && probed != nil {
			if !ep.HasDuration && probed.Format != nil && probed.Format.DurationSeconds > 0 {
				ep.Duration = probed.Format.DurationSeconds
				ep.HasDuration = true
			}
			if !ep.HasAudioInfo {
				ep.AudioIdx = japaneseAudioIndex(probed)
				ep.HasAudioInfo = true
			}
			d.persistProbedTechnicalInfo(ctx, ep, probed)
		}
		if ep.Duration == 0 {
			ep.Duration = 1440.0
		}
	}
}

func (d *Detector) loadEpisodesWithOptions(ctx context.Context, mediaID int, resolveAudio bool) ([]episodeFile, int, error) {
	localFiles, err := db.GetLocalFilesByMediaID(d.db, mediaID)
	if err != nil {
		return nil, 0, err
	}

	var episodes []episodeFile
	seenEp := make(map[int]bool, len(localFiles))
	for _, lf := range localFiles {
		if lf.GetType() == dto.LocalFileTypeSpecial || lf.GetType() == dto.LocalFileTypeNC {
			continue
		}
		epNum := lf.GetEpisodeNumber()
		if epNum <= 0 || seenEp[epNum] {
			continue
		}
		seenEp[epNum] = true
		// ffprobe y ffmpeg leen input, no lf.Path: en Drive la ruta gdrive:// no se puede abrir.
		// Con resolveAudio=false (Paso 1) evitamos llamadas de red (refreshDriveRevision/ffprobe).
		input := lf.Path
		if resolveAudio {
			input = d.ffmpegInput(lf.Path)
		}
		var duration float64
		var hasDuration bool
		if lf.TechnicalInfo != nil && lf.TechnicalInfo.Duration > 0 {
			duration = lf.TechnicalInfo.Duration.Seconds()
			hasDuration = true
		}
		hasAudioInfo := lf.TechnicalInfo != nil && len(lf.TechnicalInfo.AudioStreams) > 0
		audioIdx := -1
		if hasAudioInfo {
			audioIdx = japaneseAudioIndexFromTechInfo(lf.TechnicalInfo.AudioStreams)
		}

		if !hasDuration || !hasAudioInfo {
			if cachedMI := d.lookupCachedMediaInfo(lf, input); cachedMI != nil {
				if !hasDuration && cachedMI.Duration > 0 {
					duration = float64(cachedMI.Duration)
					hasDuration = true
				}
				if !hasAudioInfo && len(cachedMI.Audios) > 0 {
					hasAudioInfo = true
					audioIdx = japaneseAudioIndexFromMediaInfo(cachedMI.Audios)
				}
			}
		}

		var probed *ffprobe.ProbeData
		if resolveAudio && (!hasDuration || !hasAudioInfo) {
			probeCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			if data, perr := d.probeURL(probeCtx, input); perr == nil {
				probed = data
			}
			cancel()
		}
		if !hasDuration && probed != nil && probed.Format != nil && probed.Format.DurationSeconds > 0 {
			duration = probed.Format.DurationSeconds
			hasDuration = true
		}
		if duration == 0 {
			duration = 1440.0 // default 24 min si no hay duración cacheada todavía
		}
		if !hasAudioInfo && probed != nil {
			audioIdx = japaneseAudioIndex(probed)
			hasAudioInfo = true
		}

		ep := episodeFile{
			Path:          lf.Path,
			EpisodeNumber: epNum,
			Duration:      duration,
			AudioIdx:      audioIdx,
			Input:         input,
			HasDuration:   hasDuration,
			HasAudioInfo:  hasAudioInfo,
			FileSize:      lf.FileSize,
			FileModTime:   lf.FileModTime,
			FileHash:      lf.FileHash,
			localFile:     lf,
		}
		if probed != nil {
			d.persistProbedTechnicalInfo(ctx, &ep, probed)
		}
		episodes = append(episodes, ep)
	}

	sort.Slice(episodes, func(i, j int) bool {
		return episodes[i].EpisodeNumber < episodes[j].EpisodeNumber

	})

	// mediaID es el id externo (derivado de TMDB) con el que se indexan
	// local_file.media_id y episode_skip_times.media_id, NO la PK de
	// library_media: los dos espacios de ids no se solapan, así que buscar
	// `library_media.id = mediaID` nunca encuentra la serie y dejaba malID en 0
	// (lo que desactivaba silenciosamente el Método A). Resolvemos la serie por
	// la FK que ya traen los archivos, que vale igual para series y para
	// películas (cuyo id externo va prefijado) sin depender de esa convención.
	var libraryMediaID uint
	for _, lf := range localFiles {
		if lf.LibraryMediaId > 0 {
			libraryMediaID = lf.LibraryMediaId
			break
		}
	}

	var malID int
	if libraryMediaID > 0 {
		var lm models.LibraryMedia
		if err := d.db.Gorm().Where("id = ?", libraryMediaID).First(&lm).Error; err == nil {
			malID = lm.MyanimelistId
		}

		// Enriquecer episodios con SagaKey y Title desde library_episodes.
		var libEps []models.LibraryEpisode
		if err := d.db.Gorm().
			Select("episode_number, absolute_number, season_number, saga_id, saga_name, title").
			Where("library_media_id = ?", libraryMediaID).
			Find(&libEps).Error; err == nil && len(libEps) > 0 {
			byEp := make(map[int]models.LibraryEpisode, len(libEps))
			for _, le := range libEps {
				if le.AbsoluteNumber > 0 {
					byEp[le.AbsoluteNumber] = le
				}
				if le.EpisodeNumber > 0 {
					if _, exists := byEp[le.EpisodeNumber]; !exists {
						byEp[le.EpisodeNumber] = le
					}
				}
			}
			for i := range episodes {
				if le, ok := byEp[episodes[i].EpisodeNumber]; ok {
					episodes[i].Title = le.Title
					switch {
					case le.SagaId != "":
						episodes[i].SagaKey = le.SagaId
					case le.SagaName != "":
						episodes[i].SagaKey = le.SagaName
					case le.SeasonNumber > 0:
						episodes[i].SagaKey = fmt.Sprintf("season-%d", le.SeasonNumber)
					default:
						episodes[i].SagaKey = "default"
					}
				}
			}
		}
	}
	if malID <= 0 {
		d.logger.Warn().Int("mediaId", mediaID).Uint("libraryMediaId", libraryMediaID).
			Msg("skipdetect: sin MAL id para la serie; se omite el Método A (AnimeThemes)")
	}

	return episodes, malID, nil
}

func (d *Detector) existingSkipTimes(mediaID int) (map[int]models.EpisodeSkipTime, error) {
	var rows []models.EpisodeSkipTime
	if err := d.db.Gorm().Where("media_id = ?", mediaID).Find(&rows).Error; err != nil {
		return nil, err
	}
	out := make(map[int]models.EpisodeSkipTime, len(rows))
	for _, r := range rows {
		out[r.EpisodeNumber] = r
	}
	return out, nil
}

// buildRows convierte los resultados en filas EpisodeSkipTime, descartando (belt
// and suspenders) cualquier episodio cuya fila actual sea de fuente protegida.
// Las filas "aniskip" (comunidad, de otra release/corte) ceden ante detecciones
// medidas sobre el archivo real: "animethemes", "fpcross" y "subtitle" de alta
// confianza (>= subHighConfThreshold).
func (d *Detector) buildRows(mediaID int, results map[int]detResult, existing map[int]models.EpisodeSkipTime) []models.EpisodeSkipTime {
	return d.buildRowsWithEpisodes(mediaID, results, existing, nil)
}

func (d *Detector) buildRowsWithEpisodes(mediaID int, results map[int]detResult, existing map[int]models.EpisodeSkipTime, epByNum map[int]episodeFile) []models.EpisodeSkipTime {
	var rows []models.EpisodeSkipTime
	for ep, r := range results {
		var epDur float64
		if epByNum != nil {
			epDur = epByNum[ep].Duration
		}
		if row, has := existing[ep]; has {
			if row.Source == "animethemes" {
				sameOpEd := r.Source == "animethemes" &&
					r.OpStart == row.OpStart && r.OpEnd == row.OpEnd &&
					r.EdOffset == row.EdOffset && r.EdEnd == row.EdEnd
				recapChanged := r.RecapStart != row.RecapStart || r.RecapEnd != row.RecapEnd
				previewAdded := row.PreviewEnd == 0 && r.PreviewEnd > 0
				if !sameOpEd || (!recapChanged && !previewAdded) {
					continue
				}
			} else if protectedSources[row.Source] {
				continue
			}
			if row.Source == "aniskip" {
				if r.Source == "aniskip" {
					// Enriquecimiento/reparación de Recap, Preview, OP o ED faltante/inválido sin cambiar Source ni pisar mitades válidas.
					opChanged := r.OpStart != row.OpStart || r.OpEnd != row.OpEnd
					edChanged := r.EdOffset != row.EdOffset || r.EdEnd != row.EdEnd
					recapChanged := r.RecapStart != row.RecapStart || r.RecapEnd != row.RecapEnd
					previewChanged := r.PreviewStart != row.PreviewStart || r.PreviewEnd != row.PreviewEnd
					if !opChanged && !edChanged && !recapChanged && !previewChanged {
						continue
					}
				} else if !canSupersedeAniskip(r) {
					continue
				} else {
					// La detección medida sobre el archivo real (animethemes, fpcross o
					// subtitle de alta confianza) puede haber resuelto solo OP o solo ED:
					// conservar el lado que no midió si la marca comunitaria es válida, más
					// Recap/Preview no conflictivos.
					if r.OpEnd <= 0 && row.OpEnd > 0 {
						r.OpStart, r.OpEnd = row.OpStart, row.OpEnd
					}
					if r.EdOffset <= 0 && row.EdOffset > 0 && !isAniskipEdInvalid(row.EdOffset, row.EdEnd, epDur, r.PreviewStart) {
						r.EdOffset, r.EdEnd = row.EdOffset, row.EdEnd
					}
					if r.RecapEnd <= 0 && row.RecapEnd > 0 && !isBogusAniskipRecap(r.OpStart, r.OpEnd, row.RecapStart, row.RecapEnd) {
						r.RecapStart, r.RecapEnd = row.RecapStart, row.RecapEnd
					}
					if r.PreviewEnd <= 0 && row.PreviewEnd > 0 {
						if r.EdOffset <= 0 || row.PreviewStart >= r.EdEnd-2.0 {
							r.PreviewStart, r.PreviewEnd = row.PreviewStart, row.PreviewEnd
						}
					}
				}
			}
		}
		if r.OpEnd > 0 && r.RecapEnd > 0 {
			r.RecapStart, r.RecapEnd = normalizeOpRecapOverlap(r.OpStart, r.OpEnd, r.RecapStart, r.RecapEnd)
		}
		if r.EdOffset > 0 && r.PreviewStart > 0 && r.PreviewStart < r.EdEnd-2.0 {
			r.PreviewStart, r.PreviewEnd = 0, 0
		}
		if r.OpEnd <= 0 && r.EdOffset <= 0 && r.RecapEnd <= 0 && r.PreviewEnd <= 0 {
			continue
		}
		rows = append(rows, models.EpisodeSkipTime{
			MediaID:       mediaID,
			EpisodeNumber: ep,
			OpStart:       r.OpStart,
			OpEnd:         r.OpEnd,
			EdOffset:      r.EdOffset,
			EdEnd:         r.EdEnd,
			RecapStart:    r.RecapStart,
			RecapEnd:      r.RecapEnd,
			PreviewStart:  r.PreviewStart,
			PreviewEnd:    r.PreviewEnd,
			Source:        r.Source,
			Confidence:    r.Confidence,
		})
	}
	return rows
}
