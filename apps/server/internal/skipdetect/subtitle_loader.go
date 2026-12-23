package skipdetect

import (
	"context"
	"io"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode"

	"kamehouse/internal/mediastream/extsubs"
	"kamehouse/internal/mediastream/videofile"
	"kamehouse/internal/mkvsubs"
)

const (
	mkvCueWindowSec  = 480.0 // primeros 8 min y últimos 8 min
	maxCuedPerWindow = 600   // cota por ventana para archivos con miles de líneas de efectos
	mkvCuedWorkers   = 8
)

var subFormatPriority = []string{".ass", ".ssa", ".srt", ".vtt"}

// localFileSource adapta *os.File a mkvsubs.Source.
type localFileSource struct {
	f    *os.File
	size int64
}

func (s *localFileSource) ReadAt(_ context.Context, p []byte, off int64) (int, error) {
	return s.f.ReadAt(p, off)
}

func (s *localFileSource) Size() int64 {
	return s.size
}

// loadDiskSubtitlesOnly lee subtítulos ya presentes en disco local (extsubs o caché
// embebida extraída), sin abrir MKV local/remoto ni lanzar extracciones on-demand.
func (d *Detector) loadDiskSubtitlesOnly(ep episodeFile) ([]SubEvent, SubSourceInfo, bool) {
	info := SubSourceInfo{Origin: "none"}
	if d.cacheDir == "" {
		return nil, info, false
	}

	// 1. Subtítulos externos sincronizados (extsubs).
	extDir := extsubs.Dir(d.cacheDir, ep.Path)
	if evs, p, ext := loadBestSubtitleFromDir(extDir); len(evs) > 0 {
		info.Origin = "extsubs"
		info.Format = formatLabelFromExt(ext)
		info.TrackName = filepath.Base(p)
		info.EventCount = len(evs)
		return evs, info, true
	}

	// 2. Subtítulos embebidos ya extraídos en caché.
	if hash, hashErr := subsCacheHash(ep.Path); hashErr == nil {
		subsDir := videofile.GetFileSubsCacheDir(d.cacheDir, hash)
		if evs, p, ext := loadBestSubtitleFromDir(subsDir); len(evs) > 0 {
			info.Origin = "cache"
			info.Format = formatLabelFromExt(ext)
			info.TrackName = filepath.Base(p)
			info.EventCount = len(evs)
			return evs, info, true
		}
	}

	return nil, info, false
}

// loadEpisodeSubtitles lee subtítulos del episodio siguiendo prioridad:
// 1) externos (extsubs), 2) caché embebida en disco, 3) MKV por índice (cues),
// 4) extracción on-demand en local si hay fileCacher.
func (d *Detector) loadEpisodeSubtitles(ctx context.Context, ep episodeFile, onDemandUsed *int) ([]SubEvent, SubSourceInfo) {
	if evs, info, ok := d.loadDiskSubtitlesOnly(ep); ok {
		return evs, info
	}
	info := SubSourceInfo{Origin: "none"}
	hash, hashErr := subsCacheHash(ep.Path)

	// 3. Lectura quirúrgica por índice MKV (local o Drive).
	if evs, mkvInfo, ok := d.loadMKVCuedSubtitles(ctx, ep); ok {
		return evs, mkvInfo
	} else if len(mkvInfo.Notes) > 0 {
		info.Notes = append(info.Notes, mkvInfo.Notes...)
	}

	// 4. Fallback on-demand local (nunca en Drive).
	if d.fileCacher != nil && !isDrivePath(ep.Path) && onDemandUsed != nil && *onDemandUsed < subMaxOnDemand {
		*onDemandUsed++
		if d.extractSubsOnDemand(ctx, ep.Path) && d.cacheDir != "" && hashErr == nil {
			subsDir := videofile.GetFileSubsCacheDir(d.cacheDir, hash)
			if evs, p, ext := loadBestSubtitleFromDir(subsDir); len(evs) > 0 {
				info.Origin = "ondemand"
				info.Format = formatLabelFromExt(ext)
				info.TrackName = filepath.Base(p)
				info.EventCount = len(evs)
				return evs, info
			}
		}
	}

	return nil, info
}

type subtitleCandidate struct {
	path  string
	ext   string
	score int
}

func formatRankFromExt(ext string) int {
	switch strings.ToLower(ext) {
	case ".ass", ".ssa":
		return 100
	case ".srt":
		return 50
	case ".vtt":
		return 40
	default:
		return 0
	}
}

func collectSubtitleCandidates(dir string) []subtitleCandidate {
	if dir == "" {
		return nil
	}
	var cands []subtitleCandidate
	for _, ext := range subFormatPriority {
		matches, err := filepath.Glob(filepath.Join(dir, "*"+ext))
		if err != nil || len(matches) == 0 {
			continue
		}
		for _, m := range matches {
			base := filepath.Base(m)
			score := formatRankFromExt(ext) + trackScore(base)
			cands = append(cands, subtitleCandidate{path: m, ext: ext, score: score})
		}
	}
	sort.SliceStable(cands, func(i, j int) bool {
		if cands[i].score != cands[j].score {
			return cands[i].score > cands[j].score
		}
		return cands[i].path < cands[j].path
	})
	return cands
}

func findBestSubtitleInDir(dir string) (string, string) {
	cands := collectSubtitleCandidates(dir)
	if len(cands) == 0 {
		return "", ""
	}
	return cands[0].path, cands[0].ext
}

func loadBestSubtitleFromDir(dir string) ([]SubEvent, string, string) {
	cands := collectSubtitleCandidates(dir)
	if len(cands) == 0 {
		return nil, "", ""
	}
	var fallbackEvs []SubEvent
	var fallbackCand subtitleCandidate
	for _, cand := range cands {
		evs := parseSubtitleFile(cand.path, cand.ext)
		if len(evs) == 0 {
			continue
		}
		if len(fallbackEvs) == 0 {
			fallbackEvs = evs
			fallbackCand = cand
		}
		// Si la pista ganadora por nombre casi no tiene diálogo (ej. pista de solo carteles
		// sin etiquetar como Signs), seguir buscando una pista con diálogo completo.
		if countDialogueEvents(evs) >= 12 {
			return evs, cand.path, cand.ext
		}
	}
	if len(fallbackEvs) > 0 {
		return fallbackEvs, fallbackCand.path, fallbackCand.ext
	}
	return nil, "", ""
}

func countDialogueEvents(evs []SubEvent) int {
	n := 0
	for _, e := range evs {
		if e.IsKaraoke || e.HasMusic || e.CleanText == "" {
			continue
		}
		if e.Format == "ass" && isNonDialogueOverlayStyle(e.Style) {
			continue
		}
		n++
	}
	return n
}

func parseSubtitleFile(path, ext string) []SubEvent {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	evs := ParseSubtitlesByExt(f, ext)
	sort.SliceStable(evs, func(i, j int) bool { return evs[i].Start < evs[j].Start })
	return evs
}

func formatLabelFromExt(ext string) string {
	switch strings.ToLower(strings.TrimPrefix(ext, ".")) {
	case "ass", "ssa":
		return "ass"
	case "srt":
		return "srt"
	case "vtt":
		return "vtt"
	default:
		return ""
	}
}

func (d *Detector) loadMKVCuedSubtitles(ctx context.Context, ep episodeFile) ([]SubEvent, SubSourceInfo, bool) {
	info := SubSourceInfo{Origin: "none"}

	var (
		src    mkvsubs.Source
		closer io.Closer
		err    error
	)
	if isDrivePath(ep.Path) {
		if d.mkvSourceOpener == nil {
			return nil, info, false
		}
		src, closer, err = d.mkvSourceOpener(ctx, ep.Path)
	} else if strings.EqualFold(filepath.Ext(ep.Path), ".mkv") {
		f, oerr := os.Open(ep.Path)
		if oerr == nil {
			if st, serr := f.Stat(); serr == nil && st.Size() > 0 {
				src = &localFileSource{f: f, size: st.Size()}
				closer = f
			} else {
				f.Close()
				return nil, info, false
			}
		} else {
			err = oerr
		}
	} else {
		return nil, info, false
	}

	if closer != nil {
		defer closer.Close()
	}
	if err != nil || src == nil {
		return nil, info, false
	}

	mf, err := mkvsubs.Open(ctx, src, mkvsubs.Options{ChunkSize: 256 << 10})
	if err != nil {
		return nil, info, false
	}

	subTracks := mf.SubtitleTracks()
	if len(subTracks) == 0 {
		return nil, info, false
	}
	var cueCounts map[uint64]int
	if mf.HasCues() {
		cueCounts = make(map[uint64]int, len(subTracks))
		for _, t := range subTracks {
			if t.Format() == mkvsubs.FormatUnknown {
				continue
			}
			cueCounts[t.Number] = len(mf.TrackCues(t.Number, 0, math.MaxInt64))
		}
	}
	track := pickBestMKVSubtitleTrackWithCues(subTracks, cueCounts)
	if track == nil {
		info.Notes = append(info.Notes, "solo hay pistas de subtítulos de imagen (PGS/VobSub), no analizables como texto")
		return nil, info, false
	}

	durMs := int64(ep.Duration * 1000)
	if durMs <= 0 && mf.DurationMs() > 0 {
		durMs = mf.DurationMs()
	}

	cueCap := maxCuedPerWindow
	if !isDrivePath(ep.Path) {
		cueCap = 2400
	}

	winMs := int64(mkvCueWindowSec * 1000)
	startCues := coalesceMKVCues(mf.TrackCues(track.Number, 0, winMs), cueCap)

	var endCues []mkvsubs.SubCue
	if durMs > winMs {
		fromEnd := durMs - winMs
		if fromEnd < winMs {
			fromEnd = winMs + 1
		}
		endCues = coalesceMKVCues(mf.TrackCues(track.Number, fromEnd, durMs+10_000), cueCap)
	}

	cues := make([]mkvsubs.SubCue, 0, len(startCues)+len(endCues))
	cues = append(cues, startCues...)
	cues = append(cues, endCues...)

	if len(cues) == 0 {
		if !mf.HasCues() {
			info.Notes = append(info.Notes, "el MKV no tiene índice de cues para lectura directa de subtítulos")
		} else {
			info.Notes = append(info.Notes, "el MKV no indexa cues por bloque de subtítulo")
		}
		return nil, info, false
	}

	events := readMKVCuedBlocks(ctx, mf, src, track, cues)
	if len(events) == 0 {
		return nil, info, false
	}

	format := "srt"
	if track.Format() == mkvsubs.FormatASS {
		format = "ass"
	}
	info.Origin = "mkv-cued"
	info.Format = format
	info.TrackName = track.Name
	info.Language = track.Language
	info.EventCount = len(events)
	return events, info, true
}

func coalesceMKVCues(cues []mkvsubs.SubCue, maxCues int) []mkvsubs.SubCue {
	if maxCues <= 0 || len(cues) <= maxCues {
		return cues
	}
	// Primero colapsar ráfagas de efectos ASS en el mismo instante (hasta 2 cues cada 80ms),
	// preservando líneas bilingües OP/ED sin truncar el resto de la ventana.
	dedup := make([]mkvsubs.SubCue, 0, maxCues)
	var bucketStart int64 = -1000
	bucketCount := 0
	for _, c := range cues {
		if c.TimeMs-bucketStart > 80 {
			bucketStart = c.TimeMs
			bucketCount = 1
			dedup = append(dedup, c)
		} else if bucketCount < 2 {
			bucketCount++
			dedup = append(dedup, c)
		}
	}
	if len(dedup) <= maxCues {
		return dedup
	}
	out := make([]mkvsubs.SubCue, 0, maxCues)
	step := float64(len(dedup)-1) / float64(maxCues-1)
	lastIdx := -1
	for i := 0; i < maxCues; i++ {
		idx := int(float64(i)*step + 0.5)
		if idx >= len(dedup) {
			idx = len(dedup) - 1
		}
		if idx <= lastIdx {
			continue
		}
		out = append(out, dedup[idx])
		lastIdx = idx
	}
	return out
}

const (
	mkvSparseTrackMaxCues = 80
	mkvFullerTrackMinCues = 120
)

func pickBestMKVSubtitleTrack(tracks []*mkvsubs.Track) *mkvsubs.Track {
	return pickBestMKVSubtitleTrackWithCues(tracks, nil)
}

func pickBestMKVSubtitleTrackWithCues(tracks []*mkvsubs.Track, cueCounts map[uint64]int) *mkvsubs.Track {
	hasAnyCues := false
	hasFullerByFormat := make(map[mkvsubs.TextFormat]bool)
	if len(cueCounts) > 0 {
		for _, t := range tracks {
			fmt := t.Format()
			if fmt == mkvsubs.FormatUnknown {
				continue
			}
			c := cueCounts[t.Number]
			if c > 0 {
				hasAnyCues = true
			}
			if c >= mkvFullerTrackMinCues && !isSignsOrForcedTrack(t.Language+" "+t.Name) {
				hasFullerByFormat[fmt] = true
			}
		}
	}

	var best *mkvsubs.Track
	bestScore := -10000
	bestCues := -1
	for _, t := range tracks {
		fmt := t.Format()
		if fmt == mkvsubs.FormatUnknown {
			continue
		}
		score := 0
		if fmt == mkvsubs.FormatASS {
			score += 100
		} else if fmt == mkvsubs.FormatSRT {
			score += 50
		}
		score += trackScore(t.Language + " " + t.Name)

		cues := 0
		if len(cueCounts) > 0 {
			cues = cueCounts[t.Number]
			if hasAnyCues && cues == 0 {
				score -= 200
			} else if cues < mkvSparseTrackMaxCues && hasFullerByFormat[fmt] {
				score -= 40
			}
		}

		if score > bestScore || (score == bestScore && cues > bestCues) {
			bestScore = score
			bestCues = cues
			best = t
		}
	}
	return best
}

func trackTokens(label string) []string {
	return strings.FieldsFunc(strings.ToLower(label), func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
}

func isSignsOrForcedTrack(label string) bool {
	tokens := trackTokens(label)
	hasFullDialogue := false
	hasSignsOrForced := false
	hasSongs := false
	for _, tok := range tokens {
		switch tok {
		case "full", "dialogue", "dialogo", "diálogo", "dialogos", "diálogos", "completo", "completos":
			hasFullDialogue = true
		case "sign", "signs", "cartel", "carteles", "forced", "forzado", "forzados", "typeset", "typesetting", "sfx", "commentary":
			hasSignsOrForced = true
		case "song", "songs", "cancion", "canción", "canciones":
			hasSongs = true
		}
	}
	if hasSignsOrForced {
		return true
	}
	if hasSongs && !hasFullDialogue {
		return true
	}
	return false
}

func isFullDialogueTrack(label string) bool {
	for _, tok := range trackTokens(label) {
		switch tok {
		case "full", "dialogue", "dialogo", "diálogo", "dialogos", "diálogos", "completo", "completos":
			return true
		}
	}
	return false
}

func trackScore(label string) int {
	score := trackLangRank(label)
	if isSignsOrForcedTrack(label) {
		score -= 1000
	} else if isFullDialogueTrack(label) {
		score += 15
	}
	return score
}

func trackLangRank(label string) int {
	tokens := trackTokens(label)
	for _, tok := range tokens {
		switch tok {
		case "spa", "lat", "latino", "latin", "es", "castellano", "espanol", "español", "spanish", "419":
			return 20
		}
	}
	for _, tok := range tokens {
		switch tok {
		case "eng", "en", "english", "ingles", "inglés":
			return 10
		}
	}
	return 0
}

func readMKVCuedBlocks(ctx context.Context, mf *mkvsubs.File, src mkvsubs.Source, track *mkvsubs.Track, cues []mkvsubs.SubCue) []SubEvent {
	type chunkRes struct {
		events []SubEvent
	}
	jobs := make(chan mkvsubs.SubCue, len(cues))
	for _, c := range cues {
		jobs <- c
	}
	close(jobs)

	workers := mkvCuedWorkers
	if len(cues) < workers {
		workers = len(cues)
	}

	var (
		mu  sync.Mutex
		out = make([]SubEvent, 0, len(cues))
		wg  sync.WaitGroup
	)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var local []SubEvent
			for cue := range jobs {
				if ctx.Err() != nil {
					return
				}
				blocks, err := mf.ReadCued(ctx, src, cue)
				if err != nil {
					continue
				}
				for _, b := range blocks {
					if ev, ok := mkvBlockToSubEvent(track, b); ok {
						local = append(local, ev)
					}
				}
			}
			if len(local) > 0 {
				mu.Lock()
				out = append(out, local...)
				mu.Unlock()
			}
		}()
	}
	wg.Wait()

	sort.SliceStable(out, func(i, j int) bool { return out[i].Start < out[j].Start })
	return out
}

func mkvBlockToSubEvent(track *mkvsubs.Track, b mkvsubs.Block) (SubEvent, bool) {
	if b.StartMs < 0 {
		return SubEvent{}, false
	}
	start := float64(b.StartMs) / 1000.0
	end := float64(b.StartMs+b.DurationMs) / 1000.0
	if b.DurationMs <= 0 {
		end = start
	}
	if track.Format() == mkvsubs.FormatASS {
		parts := strings.SplitN(string(b.Data), ",", 9)
		if len(parts) >= 9 {
			style := strings.TrimSpace(parts[2])
			effect := strings.TrimSpace(parts[7])
			rawText := parts[8]
			clean := cleanSubText(rawText, true)
			isKara := karaokeStyleRe.MatchString(style) || karaokeStyleRe.MatchString(effect) || karaokeTagRe.MatchString(rawText)
			if clean == "" && !isKara && (b.DurationMs <= 0 || assDrawingBlockRe.MatchString(rawText)) {
				return SubEvent{}, false
			}
			return SubEvent{
				Start:     start,
				End:       end,
				Style:     style,
				Effect:    effect,
				Text:      rawText,
				CleanText: clean,
				Format:    "ass",
				IsKaraoke: isKara,
				HasMusic:  hasMusicMarker(clean),
			}, true
		}
	}
	rawText := string(b.Data)
	clean := cleanSubText(rawText, false)
	if clean == "" && b.DurationMs <= 0 {
		return SubEvent{}, false
	}
	return SubEvent{
		Start:     start,
		End:       end,
		Text:      rawText,
		CleanText: clean,
		Format:    "srt",
		HasMusic:  hasMusicMarker(clean),
	}, true
}
