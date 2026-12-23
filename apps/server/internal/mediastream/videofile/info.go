package videofile

import (
	"cmp"
	"context"
	"fmt"
	"kamehouse/internal/util/ffmpegutil"
	"kamehouse/internal/util/filecache"
	"mime"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
	"github.com/samber/lo"
	"golang.org/x/sync/singleflight"
	"golang.org/x/text/language"
	"gopkg.in/vansante/go-ffprobe.v2"
)

const MediaInfoBucketName = "mediastream_mediainfo"

type MediaInfo struct {
	// The sha1 of the video file
	Sha string `json:"sha"`
	// The internal path of the video file
	Path string `json:"path"`
	// The extension currently used to store this video file
	Extension string  `json:"extension"`
	MimeCodec *string `json:"mimeCodec"`
	// The file size of the video file
	Size uint64 `json:"size"`
	// The length of the media in seconds
	Duration float32 `json:"duration"`
	// The container of the video file of this episode
	Container *string `json:"container"`
	// The video codec and information
	Video *Video `json:"video"`
	// The list of videos if there are multiples
	Videos []Video `json:"videos"`
	// The list of audio tracks
	Audios []Audio `json:"audios"`
	// The list of subtitles tracks
	Subtitles []Subtitle `json:"subtitles"`
	// The list of fonts that can be used to display subtitles
	Fonts []string `json:"fonts"`
	// The list of chapters. See Chapter for more information
	Chapters []Chapter `json:"chapters"`
}

type Video struct {
	// The codec of this stream (defined as the RFC 6381)
	Codec string `json:"codec"`
	// RFC 6381 mime codec, e.g., "video/mp4, codecs=avc1.42E01E, mp4a.40.2"
	MimeCodec *string `json:"mimeCodec"`
	// The language of this stream (as a ISO-639-2 language code)
	Language *string `json:"language"`
	// The max quality of this video track
	Quality Quality `json:"quality"`
	// The width of the video stream
	Width uint32 `json:"width"`
	// The height of the video stream
	Height uint32 `json:"height"`
	// The average bitrate of the video in bytes/s
	Bitrate uint32 `json:"bitrate"`
	// Pixel format of the video stream
	PixFmt string `json:"pixFmt"`
}

type Audio struct {
	// The index of this track on the media
	Index uint32 `json:"index"`
	// The title of the stream
	Title *string `json:"title"`
	// The language of this stream (as a ISO-639-2 language code)
	Language *string `json:"language"`
	// The codec of this stream
	Codec     string  `json:"codec"`
	MimeCodec *string `json:"mimeCodec"`
	// Is this stream the default one of its type?
	IsDefault bool `json:"isDefault"`
	// Is this stream tagged as forced? (useful only for subtitles)
	IsForced bool   `json:"isForced"`
	Channels uint32 `json:"channels"`
}

type Subtitle struct {
	// The index of this track on the media
	Index uint32 `json:"index"`
	// The title of the stream
	Title *string `json:"title"`
	// The language of this stream (as a ISO-639-2 language code)
	Language *string `json:"language"`
	// The codec of this stream
	Codec string `json:"codec"`
	// The extension for the codec
	Extension *string `json:"extension"`
	// Is this stream the default one of its type?
	IsDefault bool `json:"isDefault"`
	// Is this stream tagged as forced? (useful only for subtitles)
	IsForced bool `json:"isForced"`
	// The link to access this subtitle
	Link *string `json:"link"`
	// IsImageBased indicates a bitmap/image subtitle (PGS, DVB, XSUB).
	// These cannot be extracted as text and require burn-in during transcode.
	IsImageBased bool `json:"isImageBased"`
	// NeedsExtraction marks a track embedded in a Google Drive file that has not been
	// extracted yet (it requires downloading the whole file once). The player shows
	// it as pending and offers to extract; once extracted the flag is cleared.
	NeedsExtraction bool `json:"needsExtraction,omitempty"`
	// Progressive marks an embedded text track of a Google Drive file that is read in
	// time windows as the player advances (no need to download the whole file).
	Progressive bool `json:"progressive,omitempty"`
}

type Chapter struct {
	// The start time of the chapter (in second from the start of the episode)
	StartTime float32 `json:"startTime"`
	// The end time of the chapter (in second from the start of the episode)
	EndTime float32 `json:"endTime"`
	// The name of this chapter. This should be a human-readable name that could be presented to the user
	Name string `json:"name"`
	// The semantic type of this chapter (e.g. "opening", "ending", "preview", "prologue", "general")
	Type string `json:"type"`
}

var (
	chapterOpRe = regexp.MustCompile(`(?i)(^|[^\pL\d])op\d*([^\pL\d]|$)`)
	chapterEdRe = regexp.MustCompile(`(?i)(^|[^\pL\d])ed\d*([^\pL\d]|$)`)
)

func ClassifyChapterName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	if strings.Contains(lower, "prologue") || strings.Contains(lower, "recap") || strings.Contains(lower, "prólogo") || strings.Contains(lower, "prologo") || strings.Contains(lower, "resumen") || strings.Contains(lower, "anteriormente") || strings.Contains(lower, "previously") || strings.Contains(lower, "cold open") {
		return "prologue"
	}
	if strings.Contains(lower, "opening") || strings.Contains(lower, "intro") || strings.Contains(lower, "apertura") || strings.Contains(lower, "cabecera") || chapterOpRe.MatchString(lower) {
		return "opening"
	}
	if strings.Contains(lower, "ending") || strings.Contains(lower, "outro") || strings.Contains(lower, "credits") || strings.Contains(lower, "créditos") || strings.Contains(lower, "creditos") || strings.Contains(lower, "cierre") || chapterEdRe.MatchString(lower) {
		return "ending"
	}
	if strings.Contains(lower, "preview") || strings.Contains(lower, "avance") || strings.Contains(lower, "adelanto") || strings.Contains(lower, "proximo") || strings.Contains(lower, "próximo") || strings.Contains(lower, "next episode") || strings.Contains(lower, "next time") {
		return "preview"
	}
	return "general"
}

type MediaInfoExtractor struct {
	fileCacher *filecache.Cacher
	logger     *zerolog.Logger
	// probes colapsa los ffprobe simultaneos del mismo archivo (clave: hash de la ruta).
	probes    singleflight.Group
	probe     func(context.Context, string, string, string) (*MediaInfo, error)
	lifecycle sync.Mutex
	closed    bool
	workers   sync.WaitGroup
	ctx       context.Context
	cancel    context.CancelFunc
}

func NewMediaInfoExtractor(fileCacher *filecache.Cacher, logger *zerolog.Logger) *MediaInfoExtractor {
	ctx, cancel := context.WithCancel(context.Background())
	return &MediaInfoExtractor{
		fileCacher: fileCacher,
		logger:     logger,
		probe:      FfprobeGetInfoContext,
		ctx:        ctx,
		cancel:     cancel,
	}
}

func (e *MediaInfoExtractor) begin() bool {
	e.lifecycle.Lock()
	defer e.lifecycle.Unlock()
	if e.closed {
		return false
	}
	e.workers.Add(1)
	return true
}

// Close cancels shared probes and waits for their cache writes before cache shutdown.
func (e *MediaInfoExtractor) Close() {
	e.lifecycle.Lock()
	e.closed = true
	e.cancel()
	e.lifecycle.Unlock()
	e.workers.Wait()
}

// GetInfoContext cancels the caller's wait. Shared probes survive an individual
// caller, but Close cancels and joins them before the cache is closed.
func (e *MediaInfoExtractor) GetInfoContext(ctx context.Context, ffprobePath, path string) (mi *MediaInfo, err error) {
	if !e.begin() {
		return nil, context.Canceled
	}
	defer e.workers.Done()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	hash, err := GetHashFromPath(path)
	if err != nil {
		return nil, err
	}

	e.logger.Debug().Str("path", path).Str("hash", hash).Msg("mediastream: Getting media information [MediaInfoExtractor]")

	bucket := filecache.NewBucket(MediaInfoBucketName, 30*24*time.Hour)
	e.logger.Trace().Str("bucketName", MediaInfoBucketName).Msg("mediastream: Using cache bucket [MediaInfoExtractor]")

	e.logger.Trace().Msg("mediastream: Getting media information from cache [MediaInfoExtractor]")

	// Look in the cache
	if found, _ := e.fileCacher.Get(bucket, hash, &mi); found && mi != nil {
		e.logger.Debug().Str("hash", hash).Msg("mediastream: Media information cache HIT [MediaInfoExtractor]")
		mi = cloneMediaInfo(mi)
		repairLegacyHevcMime(mi)
		repairCachedChapters(mi)
		return mi, nil
	}

	e.logger.Debug().Str("hash", hash).Msg("mediastream: Extracting media information using FFprobe")

	// Un solo ffprobe por archivo aunque lo pidan a la vez la construccion del container (que se
	// deduplica por hash+capacidades+tipo, no solo por archivo), el calentado de la biblioteca, el
	// pretranscode, skipdetect y los endpoints de Drive: cada ffprobe de Drive lee el archivo por
	// loopback y cada uno local ocupa CPU y disco.
	flight := e.probes.DoChan(hash, func() (interface{}, error) {
		if !e.begin() {
			return nil, context.Canceled
		}
		defer e.workers.Done()
		// Otro vuelo pudo dejarlo en cache entre el Get de arriba y este punto.
		var cached *MediaInfo
		if found, _ := e.fileCacher.Get(bucket, hash, &cached); found && cached != nil {
			return cached, nil
		}

		// Desacoplado de quien lo pidio: lo comparten todos los que esperan y el tope de 40 s de
		// FfprobeGetInfoContext lo sigue acotando. Si todos se van, el resultado igual queda en cache.
		probeCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		stop := context.AfterFunc(e.ctx, cancel)
		defer stop()
		defer cancel()
		if e.ctx.Err() != nil {
			cancel()
		}
		probed, probeErr := e.probe(probeCtx, ffprobePath, path, hash)
		if probeErr != nil {
			e.logger.Error().Err(probeErr).Str("path", path).Msg("mediastream: Failed to extract media information using FFprobe")
			return nil, probeErr
		}

		// Save in the cache
		_ = e.fileCacher.Set(bucket, hash, probed)

		// [DIAGNOSTIC] Log detected audio and subtitle streams so we can
		// see exactly what ffprobe found in the file (before any filtering).
		for _, a := range probed.Audios {
			e.logger.Info().
				Uint32("index", a.Index).
				Str("codec", a.Codec).
				Uint32("channels", a.Channels).
				Bool("default", a.IsDefault).
				Msg("mediastream: [diag] audio stream")
		}
		for _, s := range probed.Subtitles {
			e.logger.Info().
				Uint32("index", s.Index).
				Str("codec", s.Codec).
				Bool("isImageBased", s.IsImageBased).
				Bool("default", s.IsDefault).
				Bool("forced", s.IsForced).
				Msg("mediastream: [diag] subtitle stream")
		}

		e.logger.Debug().Str("hash", hash).Msg("mediastream: Extracted media information using FFprobe")

		return probed, nil
	})

	select {
	case res := <-flight:
		if res.Err != nil {
			return nil, res.Err
		}
		mi = cloneMediaInfo(res.Val.(*MediaInfo))
		repairLegacyHevcMime(mi)
		repairCachedChapters(mi)
		return mi, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

//////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////////

func FfprobeGetInfo(ffprobePath, path, hash string) (*MediaInfo, error) {
	return FfprobeGetInfoContext(context.Background(), ffprobePath, path, hash)
}

// FfprobeGetInfoContext hereda la cancelación de ctx; el tope de 40 s se mantiene.
func FfprobeGetInfoContext(ctx context.Context, ffprobePath, path, hash string) (*MediaInfo, error) {

	ffprobeCtx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()

	data, err := ffmpegutil.ProbeURL(ffprobeCtx, ffprobePath, path)
	if err != nil {
		return nil, err
	}

	ext := strings.TrimPrefix(PathExt(path), ".")

	sizeUint64, _ := strconv.ParseUint(data.Format.Size, 10, 64)

	mi := &MediaInfo{
		Sha:       hash,
		Path:      path,
		Extension: ext,
		Size:      sizeUint64,
		Duration:  float32(data.Format.DurationSeconds),
		Container: cmp.Or(lo.ToPtr(data.Format.FormatName), nil),
	}

	// Get the video streams
	mi.Videos = streamToMap(data.Streams, ffprobe.StreamVideo, func(stream *ffprobe.Stream, i uint32) Video {
		lang, _ := language.Parse(stream.Tags.Language)
		bitrate, _ := strconv.ParseUint(cmp.Or(stream.BitRate, data.Format.BitRate), 10, 32)
		return Video{
			Codec:     stream.CodecName,
			MimeCodec: streamToMimeCodec(stream),
			Language:  nullIfZero(lang.String()),
			Quality:   heightToQuality(uint32(stream.Height)),
			Width:     uint32(stream.Width),
			Height:    uint32(stream.Height),
			// ffmpeg does not report bitrate in mkv files, fallback to bitrate of the whole container
			// (bigger than the result since it contains audio and other videos but better than nothing).
			Bitrate: uint32(bitrate),
			PixFmt:  stream.PixFmt,
		}
	})

	// Get the audio streams
	mi.Audios = streamToMap(data.Streams, ffprobe.StreamAudio, func(stream *ffprobe.Stream, i uint32) Audio {
		lang, _ := language.Parse(stream.Tags.Language)
		return Audio{
			Index:     i,
			Title:     nullIfZero(stream.Tags.Title),
			Language:  nullIfZero(lang.String()),
			Codec:     stream.CodecName,
			MimeCodec: streamToMimeCodec(stream),
			IsDefault: stream.Disposition.Default != 0,
			IsForced:  stream.Disposition.Forced != 0,
			Channels:  uint32(stream.Channels),
		}
	})

	// imageBasedSubCodecs are bitmap subtitle codecs that cannot be extracted
	// as text. They require burn-in during transcode to be rendered in a browser.
	imageBasedSubCodecs := map[string]bool{
		"hdmv_pgs_subtitle": true,
		"pgssub":            true,
		"dvb_subtitle":      true,
		"dvbsub":            true,
		"xsub":              true,
	}

	// Get the subtitle streams
	mi.Subtitles = streamToMap(data.Streams, ffprobe.StreamSubtitle, func(stream *ffprobe.Stream, i uint32) Subtitle {
		subExtensions := map[string]string{
			"subrip":            "srt",
			"ass":               "ass",
			"vtt":               "vtt",
			"ssa":               "ssa",
			"hdmv_pgs_subtitle": "sup",
		}
		isImage := imageBasedSubCodecs[stream.CodecName]
		extension, ok := subExtensions[stream.CodecName]
		var link *string
		if ok {
			x := fmt.Sprintf("/%d.%s", i, extension)
			link = &x
		}
		lang, _ := language.Parse(streamTag(stream, "language"))
		return Subtitle{
			Index:        i,
			Title:        nullIfZero(streamTag(stream, "title")),
			Language:     nullIfZero(lang.String()),
			Codec:        stream.CodecName,
			Extension:    lo.ToPtr(extension),
			IsDefault:    stream.Disposition.Default != 0,
			IsForced:     stream.Disposition.Forced != 0,
			Link:         link,
			IsImageBased: isImage,
		}
	})

	// Remove subtitles that are neither text-based nor image-based.
	// Text-based tracks (subrip/ass/vtt/ssa) have a link; image-based tracks
	// (PGS/DVB) are kept but served differently (burn-in during transcode).
	mi.Subtitles = lo.Filter(mi.Subtitles, func(item Subtitle, _ int) bool {
		if item.IsImageBased {
			// Keep image-based tracks — they will be exposed to the frontend
			// so the user can select them; rendering requires burn-in.
			return true
		}
		if item.Extension == nil || *item.Extension == "" || item.Link == nil {
			return false
		}
		return true
	})

	// Get chapters (sort chronologically before inferring missing end times)
	mi.Chapters = normalizeFfprobeChapters(data.Chapters, mi.Duration)

	// Get fonts
	mi.Fonts = streamToMap(data.Streams, ffprobe.StreamAttachment, func(stream *ffprobe.Stream, i uint32) string {
		filename, _ := stream.TagList.GetString("filename")
		return filename
	})

	var codecs []string
	if len(mi.Videos) > 0 && mi.Videos[0].MimeCodec != nil {
		codecs = append(codecs, *mi.Videos[0].MimeCodec)
	}
	if len(mi.Audios) > 0 && mi.Audios[0].MimeCodec != nil {
		codecs = append(codecs, *mi.Audios[0].MimeCodec)
	}
	container := mime.TypeByExtension(fmt.Sprintf(".%s", mi.Extension))
	if container != "" {
		if len(codecs) > 0 {
			codecsStr := strings.Join(codecs, ", ")
			mi.MimeCodec = lo.ToPtr(fmt.Sprintf("%s; codecs=\"%s\"", container, codecsStr))
		} else {
			mi.MimeCodec = &container
		}
	}

	if len(mi.Videos) > 0 {
		mi.Video = &mi.Videos[0]
	}

	return mi, nil
}

// repairLegacyHevcMime rewrites HEVC codec strings cached before the fix in
// streamToMimeCodec ("hvc1.1.4.L96.BO": level in hex, letter O, Main 10 never
// detected). MSE rejects them, so an HLS video-copy variant carrying one was
// dropped by hls.js. The cache lives 30 days; repairing on read avoids
// re-probing every file (slow for Drive sources).
func repairLegacyHevcMime(mi *MediaInfo) {
	if mi == nil {
		return
	}
	fix := func(v *Video) {
		if v == nil || v.MimeCodec == nil {
			return
		}
		old := *v.MimeCodec
		if !strings.HasPrefix(old, "hvc1.") || !strings.HasSuffix(old, ".BO") {
			return
		}
		i := strings.LastIndex(old, ".L")
		level, err := strconv.ParseInt(strings.TrimSuffix(old[i+2:], ".BO"), 16, 32)
		if i < 0 || err != nil {
			return
		}
		profile := ".1.6"
		if strings.Contains(v.PixFmt, "10") {
			profile = ".2.4"
		}
		fixed := fmt.Sprintf("hvc1%s.L%d.B0", profile, level)
		v.MimeCodec = &fixed
		if mi.MimeCodec != nil {
			repl := strings.ReplaceAll(*mi.MimeCodec, old, fixed)
			mi.MimeCodec = &repl
		}
	}
	fix(mi.Video)
	for i := range mi.Videos {
		fix(&mi.Videos[i])
	}
}

const (
	minChapterDurationSec   float32 = 1.0
	duplicateStartEpsilon   float32 = 0.05
	cachedStubStartEpsilon  float32 = 0.5
	fullEpisodeChapterRatio float32 = 0.95
)

// repairCachedChapters sanitizes chapters loaded from the 30-day MediaInfo cache:
//   - drops degenerate stubs shorter than 1s (e.g. 0..0.03s 'Intro' on DBS E111/E112),
//   - drops corrupt full-episode duplicate-start stubs (>=95% of duration when another
//     non-full-episode chapter starts near the same timestamp, e.g. DBS E110 and DBZ Kai
//     E001/E003/E013-E015),
//   - re-classifies chapter types so legacy cached entries (e.g. 'Adelanto' stored as
//     'general') immediately get their current semantic type ('preview').
func repairCachedChapters(mi *MediaInfo) {
	if mi == nil || len(mi.Chapters) == 0 {
		return
	}
	refDuration := mi.Duration
	if refDuration <= 0 {
		for _, ch := range mi.Chapters {
			if ch.EndTime > refDuration {
				refDuration = ch.EndTime
			}
		}
	}

	valid := make([]Chapter, 0, len(mi.Chapters))
	for _, ch := range mi.Chapters {
		if refDuration > 0 && ch.EndTime-ch.StartTime < minChapterDurationSec {
			continue
		}
		ch.Type = ClassifyChapterName(ch.Name)
		valid = append(valid, ch)
	}

	if refDuration > 0 && len(valid) > 1 {
		minFullSpan := refDuration * fullEpisodeChapterRatio
		cleaned := make([]Chapter, 0, len(valid))
		for i, ch := range valid {
			if ch.EndTime-ch.StartTime >= minFullSpan {
				hasShorterTwin := false
				for j, other := range valid {
					if i == j {
						continue
					}
					if other.EndTime-other.StartTime >= minFullSpan {
						continue
					}
					diff := other.StartTime - ch.StartTime
					if diff < 0 {
						diff = -diff
					}
					if diff <= cachedStubStartEpsilon {
						hasShorterTwin = true
						break
					}
				}
				if hasShorterTwin {
					continue
				}
			}
			cleaned = append(cleaned, ch)
		}
		valid = cleaned
	}

	mi.Chapters = valid
}

func nullIfZero[T comparable](v T) *T {
	var zero T
	if v != zero {
		return &v
	}
	return nil
}

// streamTag devuelve el tag del stream con ese nombre sin distinguir mayúsculas. ffprobe
// deja cada clave como está en el MKV: un nombre de pista guardado como tag "TITLE" no
// aparece en stream.Tags.Title, que solo busca "title".
func streamTag(stream *ffprobe.Stream, name string) string {
	if v, err := stream.TagList.GetString(name); err == nil && v != "" {
		return v
	}
	for key, value := range stream.TagList {
		v, ok := value.(string)
		if ok && v != "" && strings.EqualFold(key, name) {
			return v
		}
	}
	return ""
}

func streamToMap[T any](streams []*ffprobe.Stream, kind ffprobe.StreamType, mapper func(*ffprobe.Stream, uint32) T) []T {
	count := 0
	for _, stream := range streams {
		if stream.CodecType == string(kind) {
			count++
		}
	}
	ret := make([]T, count)

	i := uint32(0)
	for _, stream := range streams {
		if stream.CodecType == string(kind) {
			ret[i] = mapper(stream, i)
			i++
		}
	}
	return ret
}

func streamToMimeCodec(stream *ffprobe.Stream) *string {
	switch stream.CodecName {
	case "h264":
		ret := "avc1"

		switch strings.ToLower(stream.Profile) {
		case "high":
			ret += ".6400"
		case "main":
			ret += ".4D40"
		case "baseline":
			ret += ".42E0"
		default:
			// Default to constrained baseline if profile is invalid
			ret += ".4240"
		}

		ret += fmt.Sprintf("%02x", stream.Level)
		return &ret

	case "h265", "hevc":
		// The h265 syntax is a bit of a mystery at the time this comment was written.
		// This is what I've found through various sources:
		// FORMAT: [codecTag].[profile].[constraint?].L[level * 30].[UNKNOWN]
		ret := "hvc1"

		// ffprobe reports "Main 10"; the level is already level*30 (153 = 5.1)
		// and goes in decimal. Same strings the web client probes (client-capabilities.ts),
		// so MSE accepts the HLS variant when copying HEVC.
		if strings.EqualFold(stream.Profile, "main 10") {
			ret += ".2.4"
		} else {
			ret += ".1.6"
		}

		ret += fmt.Sprintf(".L%d.B0", stream.Level)
		return &ret

	case "av1":
		// https://aomedia.org/av1/specification/annex-a/
		// FORMAT: [codecTag].[profile].[level][tier].[bitDepth]
		ret := "av01"

		switch strings.ToLower(stream.Profile) {
		case "main":
			ret += ".0"
		case "high":
			ret += ".1"
		case "professional":
			ret += ".2"
		default:
		}

		// not sure about this field, we want pixel bit depth
		bitdepth, _ := strconv.ParseUint(stream.BitsPerRawSample, 10, 32)
		if bitdepth != 8 && bitdepth != 10 && bitdepth != 12 {
			// Default to 8 bits
			bitdepth = 8
		}

		tierflag := 'M'
		ret += fmt.Sprintf(".%02X%c.%02d", stream.Level, tierflag, bitdepth)

		return &ret

	case "aac":
		ret := "mp4a"

		switch strings.ToLower(stream.Profile) {
		case "he":
			ret += ".40.5"
		case "lc":
			ret += ".40.2"
		default:
			ret += ".40.2"
		}

		return &ret

	case "opus":
		ret := "Opus"
		return &ret

	case "ac3":
		ret := "mp4a.a5"
		return &ret

	case "eac3":
		ret := "mp4a.a6"
		return &ret

	case "flac":
		ret := "fLaC"
		return &ret

	case "alac":
		ret := "alac"
		return &ret

	default:
		return nil
	}
}

func normalizeFfprobeChapters(raw []*ffprobe.Chapter, duration float32) []Chapter {
	sortedChapters := make([]*ffprobe.Chapter, 0, len(raw))
	for _, ch := range raw {
		if ch != nil {
			sortedChapters = append(sortedChapters, ch)
		}
	}
	sort.SliceStable(sortedChapters, func(i, j int) bool {
		return sortedChapters[i].StartTimeSeconds < sortedChapters[j].StartTimeSeconds
	})
	chapters := make([]Chapter, 0, len(sortedChapters))
	for idx, chapter := range sortedChapters {
		titleName := chapter.Title()
		startTime := float32(chapter.StartTimeSeconds)
		if startTime < 0 {
			startTime = 0
		}
		endTime := float32(chapter.EndTimeSeconds)
		if endTime <= startTime {
			if idx+1 < len(sortedChapters) {
				nextStart := float32(sortedChapters[idx+1].StartTimeSeconds)
				if nextStart < 0 {
					nextStart = 0
				}
				if nextStart <= startTime+duplicateStartEpsilon {
					// Duplicate-start stub (e.g. 0..0 'Intro' before 0..84.62 'OP 02'):
					// keep degenerate so it is dropped below instead of expanding to duration.
					endTime = startTime
				} else {
					endTime = nextStart
				}
			} else if duration > startTime {
				endTime = duration
			}
		}
		if duration > startTime && endTime > duration {
			endTime = duration
		}
		if endTime-startTime < minChapterDurationSec {
			continue
		}
		chapters = append(chapters, Chapter{
			StartTime: startTime,
			EndTime:   endTime,
			Name:      titleName,
			Type:      ClassifyChapterName(titleName),
		})
	}
	return chapters
}

func heightToQuality(height uint32) Quality {
	qualities := Qualities
	for _, quality := range qualities {
		if quality.Height() >= height {
			return quality
		}
	}
	return P240
}
