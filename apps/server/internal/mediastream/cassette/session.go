package cassette

import (
	"context"
	"errors"
	"fmt"
	"kamehouse/internal/mediastream/videofile"
	"kamehouse/internal/util"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"

	"github.com/rs/zerolog"
)

// Session represents a per-file transcode session
type Session struct {
	// ready is closed once keyframes load (or fail to)
	ready chan struct{}
	// err is set if initialization fails; only read after ready is closed
	err         error
	destroyed   atomic.Bool
	destroyOnce sync.Once

	Path string
	// hash identifica el archivo de origen; viaja en la URL de las listas HLS (linkQuery).
	hash      string
	Out       string
	Keyframes *KeyframeIndex
	Info      *videofile.MediaInfo
	Ladder    []QualityLadderEntry

	// videos and audios are created lazily
	videosMu sync.Mutex
	videos   map[Quality]*Pipeline

	audiosMu sync.Mutex
	audios   map[int32]*Pipeline

	settings *Settings
	governor *Governor
	logger   *zerolog.Logger
}

// NewSession creates a transcode session and starts keyframe extraction
func NewSession(
	path, hash string,
	info *videofile.MediaInfo,
	settings *Settings,
	governor *Governor,
	logger *zerolog.Logger,
) *Session {
	s := &Session{
		ready:    make(chan struct{}),
		Path:     path,
		hash:     hash,
		Out:      filepath.Join(settings.StreamDir, hash),
		videos:   make(map[Quality]*Pipeline),
		audios:   make(map[int32]*Pipeline),
		Info:     info,
		Ladder:   BuildQualityLadder(info),
		settings: settings,
		governor: governor,
		logger:   logger,
	}

	go func() {
		defer close(s.ready)
		kf, err := getOrExtractKeyframes(path, hash, settings, logger)
		if err != nil {
			s.err = err
		} else {
			s.Keyframes = kf
		}
	}()

	if len(s.Ladder) > 0 {
		logger.Debug().
			Int("tiers", len(s.Ladder)).
			Bool("canTransmux", s.Ladder[0].OriginalCanTransmux).
			Msg("cassette: quality ladder built")
	}

	return s
}

// WaitReady blocks until the keyframe index is ready or ctx is done. The
// extraction itself is not tied to ctx: the index is shared by every client of
// this file (and cached), so one client giving up must not abort it.
func (s *Session) WaitReady(ctx context.Context) error {
	select {
	case <-s.ready:
		return s.err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// linkQuery arma los parámetros de las URLs relativas de las listas HLS: el token de acceso
// (si hay) y la versión del archivo. La URL de un segmento ("audio/1/segment-4.ts") es igual
// para todos los episodios y se sirve como inmutable por un año, así que sin la versión el
// navegador reutilizaba los segmentos de otro episodio al cambiar de pista de audio.
func (s *Session) linkQuery(token string) string {
	version := "v=" + s.hash
	if token == "" {
		return version
	}
	return "token=" + token + "&" + version
}

// master / index / segment accessors

// GetMaster returns the hls master playlist. passthrough offers only the
// video-copy tier (the client decodes the source codec natively).
func (s *Session) GetMaster(token string, passthrough bool) string {
	if passthrough && s.Info.Video != nil {
		return GenerateMasterPlaylist(s.Info, []QualityLadderEntry{{
			Quality:             Source,
			Width:               int32(s.Info.Video.Width),
			Height:              int32(s.Info.Video.Height),
			OriginalCanTransmux: true,
		}}, s.linkQuery(token))
	}
	return GenerateMasterPlaylist(s.Info, s.Ladder, s.linkQuery(token))
}

// GetVideoIndex returns the hls variant playlist for a quality
func (s *Session) GetVideoIndex(q Quality, token string) (string, error) {
	p := s.getVideoPipeline(q)
	if p == nil {
		return "", errSessionDestroyed
	}
	return p.GetIndex(token)
}

// GetVideoSegment returns the path to a video segment, blocking until ready
func (s *Session) GetVideoSegment(ctx context.Context, q Quality, seg int32) (string, error) {
	// Pipeline.GetSegment already honours ctx (WaitFor + killAllHeads on
	// disconnect), so call it directly instead of leaving a detached goroutine
	// running the encode after the client has gone away.
	p := s.getVideoPipeline(q)
	if p == nil {
		return "", errSessionDestroyed
	}
	return p.GetSegment(ctx, seg)
}

// GetAudioIndex returns the hls variant playlist for an audio track
func (s *Session) GetAudioIndex(audio int32, token string) (string, error) {
	p := s.getAudioPipeline(audio)
	if p == nil {
		return "", errSessionDestroyed
	}
	return p.GetIndex(token)
}

// GetAudioSegment returns the path to an audio segment
func (s *Session) GetAudioSegment(ctx context.Context, audio, seg int32) (string, error) {
	p := s.getAudioPipeline(audio)
	if p == nil {
		return "", errSessionDestroyed
	}
	return p.GetSegment(ctx, seg)
}

// video pipeline factory

func (s *Session) getVideoPipeline(q Quality) *Pipeline {
	s.videosMu.Lock()
	defer s.videosMu.Unlock()
	if s.destroyed.Load() {
		return nil
	}

	if p, ok := s.videos[q]; ok {
		return p
	}

	s.logger.Trace().Str("file", filepath.Base(s.Path)).Str("quality", string(q)).
		Msg("cassette: creating video pipeline")

	// Check if this quality can transmux.
	canTransmux := q == Source
	if q == Original {
		for _, entry := range s.Ladder {
			if entry.Quality == Original {
				canTransmux = entry.OriginalCanTransmux
				break
			}
		}
	}

	buildArgs := func(segmentTimes string, hw *HwAccelProfile) []string {
		args := []string{"-map", "0:V:0"}

		if canTransmux {
			// no encode, just copy.
			args = append(args, "-c:v", "copy")
			return args
		}

		if q == Original {
			// Needs transcode even for original quality (e.g. HEVC).
			args = append(args, hw.EncodeFlags...)

			avgBitrate, maxBitrate := EffectiveBitrate(Original, s.Info.Video.Bitrate)
			if avgBitrate == 0 {
				avgBitrate = 5_000_000
				maxBitrate = 8_000_000
			}

			width := util.ClosestEven(int32(s.Info.Video.Width))
			args = append(args,
				"-vf", BuildVideoFilter(hw, s.Info.Video, width, int32(s.Info.Video.Height)),
			)
			args = append(args, qualityRateControl(encoderName(*hw), avgBitrate, maxBitrate)...)

			if hw.ForcedIDR {
				args = append(args, "-forced-idr", "1")
			}
			args = append(args,
				"-force_key_frames", segmentTimes,
				"-strict", "-2",
			)
			return args
		}

		// Downscale transcode.
		args = append(args, hw.EncodeFlags...)

		width := util.ClosestEven(int32(
			float64(q.Height()) / float64(s.Info.Video.Height) * float64(s.Info.Video.Width),
		))
		args = append(args,
			"-vf", BuildVideoFilter(hw, s.Info.Video, width, int32(q.Height())),
		)
		args = append(args, qualityRateControl(encoderName(*hw), q.AverageBitrate(), q.MaxBitrate())...)
		if hw.ForcedIDR {
			args = append(args, "-forced-idr", "1")
		}
		args = append(args,
			"-force_key_frames", segmentTimes,
			"-strict", "-2",
		)
		return args
	}

	outFmt := func(eid int) string {
		return filepath.Join(s.Out, fmt.Sprintf("segment-%s-%d-%%d.ts", q, eid))
	}

	label := fmt.Sprintf("video (%s)", q)
	if canTransmux {
		label = "video (original/transmux)"
	}

	p := NewPipeline(PipelineConfig{
		Kind:       VideoKind,
		Label:      label,
		Session:    s,
		Settings:   s.settings,
		Governor:   s.governor,
		Logger:     s.logger,
		BuildArgs:  buildArgs,
		OutPathFmt: outFmt,
	})
	s.videos[q] = p
	return p
}

// audio pipeline factory

// getAudioPipeline creates or retrieves an audio pipeline.
func (s *Session) getAudioPipeline(idx int32) *Pipeline {
	s.audiosMu.Lock()
	defer s.audiosMu.Unlock()
	if s.destroyed.Load() {
		return nil
	}

	if p, ok := s.audios[idx]; ok {
		return p
	}

	s.logger.Trace().Str("file", filepath.Base(s.Path)).Int32("audio", idx).
		Msg("cassette: creating audio pipeline")

	// Get source audio info.
	var srcAudio *videofile.Audio
	for i := range s.Info.Audios {
		if int32(s.Info.Audios[i].Index) == idx {
			srcAudio = &s.Info.Audios[i]
			break
		}
	}

	decision := AudioTranscodeDecision{
		Codec:    "aac",
		Bitrate:  "128k",
		Channels: "2",
	}
	if srcAudio != nil {
		decision = DecideAudioTranscode(srcAudio)
	}

	if decision.Copy {
		s.logger.Debug().Int32("audio", idx).Str("codec", "copy").
			Msg("cassette: audio is HLS-compatible, transmuxing (no re-encode)")
	} else {
		s.logger.Debug().Int32("audio", idx).
			Str("codec", decision.Codec).
			Str("bitrate", decision.Bitrate).
			Str("channels", decision.Channels).
			Msg("cassette: audio needs re-encode")
	}

	// srcAudio puede ser nil si el cliente pidió un índice fuera de rango; en ese
	// caso caemos al idx solicitado (mismo comportamiento que antes) en vez de
	// panickear dentro de buildArgs.
	mapIdx := idx
	if srcAudio != nil {
		mapIdx = int32(srcAudio.Index)
	}

	buildArgs := func(segmentTimes string, hw *HwAccelProfile) []string {
		args := []string{
			"-map", fmt.Sprintf("0:a:%d", mapIdx),
			"-c:a", decision.Codec,
		}
		if !decision.Copy {
			args = append(args, "-ac", decision.Channels)
			if decision.Bitrate != "" {
				args = append(args, "-b:a", decision.Bitrate)
			}
			if srcAudio != nil && srcAudio.Channels > 2 {
				args = append(args, "-af", "aresample=async=1:matrix_encoding=dplii")
			} else {
				args = append(args, "-af", "aresample=async=1")
			}
		}
		return args
	}

	outFmt := func(eid int) string {
		return filepath.Join(s.Out, fmt.Sprintf("segment-a%d-%d-%%d.ts", idx, eid))
	}

	p := NewPipeline(PipelineConfig{
		Kind:       AudioKind,
		Label:      fmt.Sprintf("audio %d", idx),
		Session:    s,
		Settings:   s.settings,
		Governor:   s.governor,
		Logger:     s.logger,
		BuildArgs:  buildArgs,
		OutPathFmt: outFmt,
	})
	s.audios[idx] = p
	return p
}

// lifecycle

// KillAllPipelineHeads stops all running ffmpeg processes across video and audio
// pipelines but leaves the pipeline contexts and segment tables intact.
// Used when cleaning up finished preload heads.
func (s *Session) KillAllPipelineHeads() {
	s.videosMu.Lock()
	for _, p := range s.videos {
		p.killAllHeads()
	}
	s.videosMu.Unlock()

	s.audiosMu.Lock()
	for _, p := range s.audios {
		p.killAllHeads()
	}
	s.audiosMu.Unlock()
}

// KillStalePipelineHeads stops running ffmpeg processes across video and audio
// pipelines that do not cover a seek to seg, freeing governor slots for stale
// positions without killing a sibling head already launched for the same seek.
func (s *Session) KillStalePipelineHeads(seg int32) {
	s.videosMu.Lock()
	for _, p := range s.videos {
		p.killHeadsOutsideSeek(seg)
	}
	s.videosMu.Unlock()

	s.audiosMu.Lock()
	for _, p := range s.audios {
		p.killHeadsOutsideSeek(seg)
	}
	s.audiosMu.Unlock()
}

// Kill stops all running encode pipelines
func (s *Session) Kill() {
	s.killAllPipelines()
}

// killAllPipelines detaches the pipelines under their locks, then runs the
// blocking Pipeline.Kill (which waits for ffmpeg to exit) OUTSIDE the locks.
// Holding videosMu/audiosMu across that wait is what lets a single slow ffmpeg
// teardown stall every other pipeline access for the file.
//
// The pipelines are removed from the maps (as killQualityIfDead/killAudioIfDead
// do) because a killed Pipeline has a cancelled ctx and can never run a head
// again: a session reaped by the tracker stays in Cassette.sessions for a
// cooldown, and a client coming back during it must get fresh pipelines.
func (s *Session) killAllPipelines() {
	s.videosMu.Lock()
	videos := make([]*Pipeline, 0, len(s.videos))
	for q, p := range s.videos {
		videos = append(videos, p)
		delete(s.videos, q)
	}
	s.videosMu.Unlock()

	s.audiosMu.Lock()
	audios := make([]*Pipeline, 0, len(s.audios))
	for idx, p := range s.audios {
		audios = append(audios, p)
		delete(s.audios, idx)
	}
	s.audiosMu.Unlock()

	for _, p := range videos {
		p.Kill()
	}
	for _, p := range audios {
		p.Kill()
	}
}

// Destroy stops everything and removes output directory
func (s *Session) Destroy() {
	s.destroyOnce.Do(func() {
		s.destroyed.Store(true)
		s.logger.Debug().Str("path", s.Path).Msg("cassette: destroying session")
		s.Kill()
		_ = os.RemoveAll(s.Out)
	})
}

var errSessionDestroyed = errors.New("cassette: session destroyed")
