package skipdetect

import (
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

const (
	subHighConfThreshold       = 0.75
	subOpDialogueGapMaxStart   = 180.0
	subOpDialogueGapMaxLeadIn  = 130.0
	subCrossMinChars           = 6
	subCrossJaccardMin         = 0.75
	subCrossMinWords           = 3
	subPreviewSearchSec        = 90.0
	subPreviewMaxTailAfterSec  = 45.0
	subTitleSearchSec          = 240.0
	subRecapMinSec             = 10.0
	subRecapMaxSec             = 180.0
	subRecapBridgeGapSec       = 15.0
	subRecapSilentBridgeGapSec = 25.0
	subRecapSilentLeadInMaxSec = 20.0
	subPreviewMinSec           = 5.0
	subPreviewMaxSec           = 90.0
	subEdPreviewGapMaxSec      = 8.0
	subEdPreviewMaxGapSec      = 30.0
	subEdPreviewBridgeMinSec   = 5.0
	subEdPreviewBridgeMaxSec   = 25.0
	subEdMaxTailNoPreviewSec   = 240.0
)

var (
	titleStyleRe       = regexp.MustCompile(`(?i)^\s*(t[ií]tulos?|titles?|(ep|episode|episodio|cap[ií]tulo)[ _-]?(title|t[ií]tulo)|cartel[ _-]+(del[ _-]+)?t[ií]tulo|title[ _-]?card)([^\pL]|$)`)
	recapPhraseRe      = regexp.MustCompile(`(?i)(en el (cap[ií]tulo|episodio) anterior|anteriormente(\s+en)?|en la emisi[oó]n anterior|la [uú]ltima vez|hasta ahora en|la historia hasta ahora|resumen del (cap[ií]tulo|episodio)|recordemos lo que pas[oó]|previously on|last time on|in the previous episode|the story so far)`)
	titlePhraseRe      = regexp.MustCompile(`(?i)(hoy presentamos\s*:?|el t[ií]tulo de hoy|el (cap[ií]tulo|episodio) de hoy|today'?s episode)`)
	previewStyleRe     = regexp.MustCompile(`(?i)(^|[^\pL])(preview|next|avance|adelanto|pr[oó]ximo)([^\pL]|$)`)
	overlayStyleRe     = regexp.MustCompile(`(?i)(^|[^\pL\d])(sign|signs|cartel|carteles|cr[eé]ditos?|credits?|staff|note|notes|nota|notas|logo|type|typeset)([^\pL\d]|$)`)
	previewPhraseRe    = regexp.MustCompile(`(?i)(¡?hola,?\s*soy\s+(?:son\s+)?(goku|gok[uú]|gohan|goten|vegeta|pan|trunks|piccolo)|ossu[!,.\s]+ora\s+goku|hey,?\s*it'?s\s+me,?\s*goku|en el pr[oó]ximo (episodio|cap[ií]tulo)|pr[oó]ximo (episodio|cap[ií]tulo)|pr[oó]ximamente\s+en\b|^\s*[¡!]?\s*avance\s*(?:[:!.\-]|$)|avance del (pr[oó]ximo|siguiente)|adelanto del (pr[oó]ximo|siguiente)|el t[ií]tulo del pr[oó]ximo|el pr[oó]ximo (episodio|cap[ií]tulo) de .+ ser[aá]|no te lo pierdas|no se lo pierdan|definitivamente,?\s*no se lo pierdan|next time(\s+on)?|next episode|find out next time|don'?t miss it|stay tuned for)`)
	episodeEndPhraseRe = regexp.MustCompile(`(?i)(continuar[aá]|to be continued|tsuzuku)`)
)

type sagaDiagContext struct {
	Profile    SagaSkipProfile
	OpRepeated map[int]map[string]bool
	EdRepeated map[int]map[string]bool
}

// DiagnoseSeriesSubtitles analiza los subtítulos de todos los episodios de una serie
// agrupados por saga/temporada, combinando señales locales, detección cross-episodio
// y perfilado automático por saga (estilos y frases de activación aprendidas).
func DiagnoseSeriesSubtitles(
	episodes []episodeFile,
	eventsByEp map[int][]SubEvent,
	sourcesByEp map[int]SubSourceInfo,
) map[int]EpisodeDiagnosis {
	out, _ := diagnoseSeriesSubtitlesWithContext(episodes, eventsByEp, sourcesByEp)
	return out
}

func diagnoseSeriesSubtitlesWithContext(
	episodes []episodeFile,
	eventsByEp map[int][]SubEvent,
	sourcesByEp map[int]SubSourceInfo,
) (map[int]EpisodeDiagnosis, map[string]sagaDiagContext) {
	out := make(map[int]EpisodeDiagnosis, len(episodes))
	sortedEventsByEp := make(map[int][]SubEvent, len(eventsByEp))
	for epNum, evs := range eventsByEp {
		if len(evs) == 0 {
			continue
		}
		cp := make([]SubEvent, len(evs))
		copy(cp, evs)
		sort.SliceStable(cp, func(i, j int) bool {
			if cp[i].Start != cp[j].Start {
				return cp[i].Start < cp[j].Start
			}
			return cp[i].End < cp[j].End
		})
		sortedEventsByEp[epNum] = cp
	}
	eventsByEp = sortedEventsByEp

	groups := groupEpisodesBySaga(episodes)
	ctxBySaga := make(map[string]sagaDiagContext, len(groups))

	for _, group := range groups {
		opRepeated, edRepeated := findRepeatedLyricLines(group.Episodes, eventsByEp)
		profile := buildSagaProfile(group.Key, group.Episodes, eventsByEp, opRepeated, edRepeated)
		ctxBySaga[group.Key] = sagaDiagContext{
			Profile:    profile,
			OpRepeated: opRepeated,
			EdRepeated: edRepeated,
		}

		var opDurs, edDurs []float64
		groupDiags := make([]EpisodeDiagnosis, 0, len(group.Episodes))

		for _, ep := range group.Episodes {
			evs := eventsByEp[ep.EpisodeNumber]
			src := sourcesByEp[ep.EpisodeNumber]
			if src.Origin == "" {
				src.Origin = "none"
			}

			diag := EpisodeDiagnosis{
				EpisodeNumber: ep.EpisodeNumber,
				SagaKey:       group.Key,
				Duration:      ep.Duration,
				Source:        src,
			}

			if len(evs) == 0 {
				if len(src.Notes) > 0 {
					diag.Warnings = append(diag.Warnings, src.Notes...)
				} else {
					diag.Warnings = append(diag.Warnings, "no se encontraron subtítulos de texto para analizar")
				}
				diag.NeedsFallback = true
				groupDiags = append(groupDiags, diag)
				continue
			}

			diag.Op = diagnoseOpSegment(evs, opRepeated[ep.EpisodeNumber], profile)
			diag.Preview = diagnosePreviewSegment(evs, ep.Duration, edRepeated[ep.EpisodeNumber], profile)
			diag.Ed = diagnoseEdSegment(evs, ep.Duration, edRepeated[ep.EpisodeNumber], diag.Preview, profile)
			// Si un preview temprano cegó la detección del ED real, reintentar ED sin preview
			// y re-anclar el preview estrictamente después del ED.
			if diag.Preview != nil && diag.Ed == nil {
				if edNoPreview := diagnoseEdSegment(evs, ep.Duration, edRepeated[ep.EpisodeNumber], nil, profile); edNoPreview != nil && edNoPreview.End > diag.Preview.Start+2.0 {
					diag.Ed = edNoPreview
					diag.Preview = diagnosePreviewSegmentAfter(evs, ep.Duration, diag.Ed.End-2.0, edRepeated[ep.EpisodeNumber], profile)
					if diag.Preview != nil {
						bridgeEdToPreview(evs, diag.Ed, diag.Preview, ep.Duration, edRepeated[ep.EpisodeNumber], profile)
					}
				}
			}
			// Garantizar que PreviewStart nunca quede antes de EdEnd - 2.
			if diag.Ed != nil && diag.Preview != nil && diag.Preview.Start < diag.Ed.End-2.0 {
				diag.Preview = diagnosePreviewSegmentAfter(evs, ep.Duration, diag.Ed.End-2.0, edRepeated[ep.EpisodeNumber], profile)
				if diag.Preview != nil && diag.Preview.Start < diag.Ed.End-2.0 {
					diag.Preview = nil
				}
			}
			diag.Recap = diagnoseRecapSegment(evs, diag.Op, opRepeated[ep.EpisodeNumber], ep.Title, profile)
			if diag.Op != nil && diag.Recap != nil {
				rs, re := bridgeOpRecap(evs, diag.Op.Start, diag.Op.End, diag.Recap.Start, diag.Recap.End, opRepeated[ep.EpisodeNumber], profile)
				if re <= 0 {
					diag.Recap = nil
				} else {
					diag.Recap.Start, diag.Recap.End = rs, re
				}
			}

			if diag.Op != nil && diag.Op.Confidence >= subHighConfThreshold {
				opDurs = append(opDurs, diag.Op.End-diag.Op.Start)
			}
			if diag.Ed != nil && diag.Ed.Confidence >= subHighConfThreshold {
				edDurs = append(edDurs, diag.Ed.End-diag.Ed.Start)
			}
			groupDiags = append(groupDiags, diag)
		}

		if len(opDurs) > 0 {
			profile.TypicalOpDurSec = median(opDurs)
		}
		if len(edDurs) > 0 {
			profile.TypicalEdDurSec = median(edDurs)
		}

		for _, diag := range groupDiags {
			if len(eventsByEp[diag.EpisodeNumber]) > 0 {
				if diag.Op != nil && diag.Op.Confidence < subHighConfThreshold && profile.TypicalOpDurSec > 0 {
					if math.Abs((diag.Op.End-diag.Op.Start)-profile.TypicalOpDurSec) <= 5.0 {
						diag.Op.Confidence = 0.68
						diag.Op.Signals = append(diag.Op.Signals, "saga_typical_duration")
					}
				}
				if diag.Op == nil {
					diag.Warnings = append(diag.Warnings, "no se detectó opening claro en los subtítulos")
				} else if diag.Op.Confidence < subHighConfThreshold {
					diag.Warnings = append(diag.Warnings, "opening inferido solo por hueco de diálogo (baja confianza)")
				}
				if diag.Duration > 0 && diag.Ed == nil {
					diag.Warnings = append(diag.Warnings, "no se detectó ending claro en los subtítulos")
				} else if diag.Ed != nil && diag.Ed.Confidence < subHighConfThreshold {
					diag.Warnings = append(diag.Warnings, "ending inferido solo por hueco de diálogo (baja confianza)")
				}
				diag.NeedsFallback = (diag.Op == nil || diag.Op.Confidence < subHighConfThreshold) ||
					(diag.Ed == nil || diag.Ed.Confidence < subHighConfThreshold)
			}
			out[diag.EpisodeNumber] = diag
		}
	}
	return out, ctxBySaga
}

// findRepeatedLyricLines identifica qué líneas normalizadas (o muy similares por Jaccard)
// aparecen en múltiples episodios dentro de la zona de OP o de ED.
func findRepeatedLyricLines(
	episodes []episodeFile,
	eventsByEp map[int][]SubEvent,
) (opRepeated map[int]map[string]bool, edRepeated map[int]map[string]bool) {
	opRepeated = make(map[int]map[string]bool, len(episodes))
	edRepeated = make(map[int]map[string]bool, len(episodes))

	epsWithSubs := 0
	for _, ep := range episodes {
		if len(eventsByEp[ep.EpisodeNumber]) > 0 {
			epsWithSubs++
		}
	}
	if epsWithSubs < 2 {
		return opRepeated, edRepeated
	}

	minEps := epsWithSubs / 2
	if minEps < 2 {
		minEps = 2
	}
	if minEps > 3 {
		minEps = 3
	}

	type zoneLine struct {
		epNum int
		norm  string
		words []string
	}

	collectZone := func(isED bool) map[int]map[string]bool {
		exactEps := make(map[string]map[int]bool)
		var allLines []zoneLine
		seenInEp := make(map[int]map[string]bool)

		for _, ep := range episodes {
			evs := eventsByEp[ep.EpisodeNumber]
			if len(evs) == 0 {
				continue
			}
			if isED && ep.Duration <= 0 {
				continue
			}
			lo, hi := 0.0, subOpZoneSec
			if isED {
				lo = math.Max(0, ep.Duration-subEdZoneSec)
				hi = ep.Duration
			}
			epSet := make(map[string]bool)
			for _, e := range evs {
				if e.Start < lo || e.Start > hi {
					continue
				}
				if isED && ((e.Format == "ass" && (previewStyleRe.MatchString(e.Style) || previewStyleRe.MatchString(e.Effect))) || previewPhraseRe.MatchString(e.CleanText)) {
					continue
				}
				norm := normalizeLyricLine(e.CleanText)
				if len([]rune(norm)) < subCrossMinChars {
					continue
				}
				if !epSet[norm] {
					epSet[norm] = true
					if exactEps[norm] == nil {
						exactEps[norm] = make(map[int]bool)
					}
					exactEps[norm][ep.EpisodeNumber] = true
					words := strings.Fields(norm)
					if len(words) >= subCrossMinWords {
						allLines = append(allLines, zoneLine{epNum: ep.EpisodeNumber, norm: norm, words: words})
					}
				}
			}
			seenInEp[ep.EpisodeNumber] = epSet
		}

		// Líneas repetidas por coincidencia exacta.
		repeatedNorms := make(map[string]bool)
		for norm, eps := range exactEps {
			if len(eps) >= minEps {
				repeatedNorms[norm] = true
			}
		}

		// Líneas repetidas por similitud Jaccard (>= 0.75) cuando aún no alcanzaron minEps.
		// Se agrupa solo sobre líneas únicas de >= 3 palabras que no matchearon exacto.
		if len(allLines) > 0 && len(allLines) <= 1500 {
			uniqueLines := make([]zoneLine, 0, len(exactEps))
			seenUnique := make(map[string]bool)
			for _, l := range allLines {
				if repeatedNorms[l.norm] || seenUnique[l.norm] {
					continue
				}
				seenUnique[l.norm] = true
				uniqueLines = append(uniqueLines, l)
			}
			for i := 0; i < len(uniqueLines); i++ {
				a := uniqueLines[i]
				matchedEps := make(map[int]bool)
				for ep := range exactEps[a.norm] {
					matchedEps[ep] = true
				}
				clusterNorms := []string{a.norm}
				for j := 0; j < len(uniqueLines); j++ {
					if i == j {
						continue
					}
					b := uniqueLines[j]
					if jaccardTokens(a.words, b.words) >= subCrossJaccardMin {
						for ep := range exactEps[b.norm] {
							matchedEps[ep] = true
						}
						clusterNorms = append(clusterNorms, b.norm)
					}
				}
				if len(matchedEps) >= minEps {
					for _, n := range clusterNorms {
						repeatedNorms[n] = true
					}
				}
			}
		}

		res := make(map[int]map[string]bool, len(episodes))
		for epNum, epSet := range seenInEp {
			m := make(map[string]bool)
			for norm := range epSet {
				if repeatedNorms[norm] {
					m[norm] = true
				}
			}
			if len(m) > 0 {
				res[epNum] = m
			}
		}
		return res
	}

	opRepeated = collectZone(false)
	edRepeated = collectZone(true)
	return opRepeated, edRepeated
}

func normalizeLyricLine(s string) string {
	var b strings.Builder
	lastSpace := true
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			b.WriteRune(r)
			lastSpace = false
		} else if !lastSpace {
			b.WriteByte(' ')
			lastSpace = true
		}
	}
	return strings.TrimSpace(b.String())
}

func jaccardTokens(a, b []string) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	setA := make(map[string]bool, len(a))
	for _, w := range a {
		setA[w] = true
	}
	inter := 0
	setB := make(map[string]bool, len(b))
	for _, w := range b {
		if !setB[w] {
			setB[w] = true
			if setA[w] {
				inter++
			}
		}
	}
	union := len(setA) + len(setB) - inter
	if union <= 0 {
		return 0
	}
	return float64(inter) / float64(union)
}

func diagnoseOpSegment(evs []SubEvent, repeated map[string]bool, profile SagaSkipProfile) *SegmentDiagnosis {
	var karaokeEvs, crossEvs, musicEvs, styleEvs []SubEvent
	for _, e := range evs {
		if e.Start < 0 || e.Start > subOpZoneSec {
			continue
		}
		if e.IsKaraoke {
			karaokeEvs = append(karaokeEvs, e)
		}
		if e.Format == "ass" && profile.hasOpStyle(e.Style) {
			styleEvs = append(styleEvs, e)
		}
		if len(repeated) > 0 && repeated[normalizeLyricLine(e.CleanText)] {
			crossEvs = append(crossEvs, e)
		}
		if e.HasMusic {
			musicEvs = append(musicEvs, e)
		}
	}

	var kWin, cWin, mWin, sWin *[2]float64
	if w := subSpanOf(karaokeEvs); w != nil && ValidOpWindow(w[0], w[1]) {
		kWin = w
	}
	if w := subSpanOf(styleEvs); w != nil && ValidOpWindow(w[0], w[1]) {
		sWin = w
	}
	if w := subSpanOf(crossEvs); w != nil && ValidOpWindow(w[0], w[1]) {
		cWin = w
	}
	if w := subSpanOf(musicEvs); w != nil && ValidOpWindow(w[0], w[1]) {
		mWin = w
	}

	kIsLearnedStyle := false
	if kWin == nil && sWin != nil {
		kWin = sWin
		kIsLearnedStyle = true
	}

	var seg *SegmentDiagnosis
	if kWin != nil && cWin != nil {
		ov := math.Max(overlapFraction(kWin[0], kWin[1], cWin[0], cWin[1]), overlapFraction(cWin[0], cWin[1], kWin[0], kWin[1]))
		if ov >= 0.50 {
			signals := []string{"ass_karaoke", "cross_ep_lyrics"}
			if kIsLearnedStyle {
				signals[0] = "saga_learned_style"
			}
			if mWin != nil && (overlapFraction(kWin[0], kWin[1], mWin[0], mWin[1]) >= 0.50 || overlapFraction(cWin[0], cWin[1], mWin[0], mWin[1]) >= 0.50) {
				signals = append(signals, "music_symbols")
			}
			start, end := kWin[0], kWin[1]
			if cWin[0] < start {
				start = cWin[0]
			}
			if cWin[1] > end {
				end = cWin[1]
			}
			if !ValidOpWindow(start, end) {
				if !kIsLearnedStyle && (kWin[1]-kWin[0]) >= (cWin[1]-cWin[0]) {
					start, end = kWin[0], kWin[1]
				} else {
					start, end = cWin[0], cWin[1]
				}
			}
			seg = &SegmentDiagnosis{Start: start, End: end, Confidence: 0.95, Signals: signals}
		} else if !kIsLearnedStyle && (kWin[1]-kWin[0]) >= (cWin[1]-cWin[0]) {
			signals := []string{"ass_karaoke"}
			conf := 0.85
			if mWin != nil && overlapFraction(kWin[0], kWin[1], mWin[0], mWin[1]) >= 0.50 {
				signals = append(signals, "music_symbols")
				conf = 0.88
			}
			seg = &SegmentDiagnosis{Start: kWin[0], End: kWin[1], Confidence: conf, Signals: signals}
		} else {
			signals := []string{"cross_ep_lyrics"}
			conf := 0.88
			if mWin != nil && overlapFraction(cWin[0], cWin[1], mWin[0], mWin[1]) >= 0.50 {
				signals = append(signals, "music_symbols")
				conf = 0.91
			}
			seg = &SegmentDiagnosis{Start: cWin[0], End: cWin[1], Confidence: conf, Signals: signals}
		}
	} else if cWin != nil {
		signals := []string{"cross_ep_lyrics"}
		conf := 0.88
		if mWin != nil && overlapFraction(cWin[0], cWin[1], mWin[0], mWin[1]) >= 0.50 {
			signals = append(signals, "music_symbols")
			conf = 0.91
		}
		seg = &SegmentDiagnosis{Start: cWin[0], End: cWin[1], Confidence: conf, Signals: signals}
	} else if kWin != nil {
		sig := "ass_karaoke"
		if kIsLearnedStyle {
			sig = "saga_learned_style"
		}
		signals := []string{sig}
		conf := 0.85
		if mWin != nil && overlapFraction(kWin[0], kWin[1], mWin[0], mWin[1]) >= 0.50 {
			signals = append(signals, "music_symbols")
			conf = 0.88
		}
		seg = &SegmentDiagnosis{Start: kWin[0], End: kWin[1], Confidence: conf, Signals: signals}
	} else if mWin != nil {
		seg = &SegmentDiagnosis{Start: mWin[0], End: mWin[1], Confidence: 0.78, Signals: []string{"music_symbols"}}
	}

	if seg != nil {
		// Si la primera letra cantada arranca tras un lead-in instrumental corto (<=10s)
		// y no hay diálogo hablado antes, el opening empieza en 00:00.
		if seg.Start > 0 && seg.Start <= 10.0 && !hasDialogueBefore(evs, seg.Start, repeated, profile) && ValidOpWindow(0, seg.End) {
			seg.Start = 0
			seg.Signals = append(seg.Signals, "snap_to_zero")
		}
		return seg
	}

	if gap := subDialogueGap(evs, 0, subOpZoneSec); gap != nil && ValidOpWindow(gap[0], gap[1]) {
		return &SegmentDiagnosis{Start: gap[0], End: gap[1], Confidence: 0.55, Signals: []string{"dialogue_gap"}}
	}
	return nil
}

func diagnoseEdSegment(evs []SubEvent, dur float64, repeated map[string]bool, preview *SegmentDiagnosis, profile SagaSkipProfile) *SegmentDiagnosis {
	if dur <= 0 {
		return nil
	}
	lo := math.Max(0, dur-subEdZoneSec)

	var karaokeEvs, crossEvs, musicEvs, styleEvs []SubEvent
	for _, e := range evs {
		if e.Start < lo || e.Start > dur {
			continue
		}
		if preview != nil && e.Start >= preview.Start-0.25 {
			continue
		}
		if e.IsKaraoke {
			karaokeEvs = append(karaokeEvs, e)
		}
		if e.Format == "ass" && profile.hasEdStyle(e.Style) {
			styleEvs = append(styleEvs, e)
		}
		if len(repeated) > 0 && repeated[normalizeLyricLine(e.CleanText)] {
			crossEvs = append(crossEvs, e)
		}
		if e.HasMusic {
			musicEvs = append(musicEvs, e)
		}
	}

	var kWin, cWin, mWin, sWin *[2]float64
	if w := subEdSpanOf(karaokeEvs, evs, dur, preview, repeated, profile); w != nil {
		kWin = w
	}
	if w := subEdSpanOf(styleEvs, evs, dur, preview, repeated, profile); w != nil {
		sWin = w
	}
	if w := subEdSpanOf(crossEvs, evs, dur, preview, repeated, profile); w != nil {
		cWin = w
	}
	if w := subEdSpanOf(musicEvs, evs, dur, preview, repeated, profile); w != nil {
		mWin = w
	}

	kIsLearnedStyle := false
	if kWin == nil && sWin != nil {
		kWin = sWin
		kIsLearnedStyle = true
	}

	var seg *SegmentDiagnosis
	if kWin != nil && cWin != nil {
		ov := math.Max(overlapFraction(kWin[0], kWin[1], cWin[0], cWin[1]), overlapFraction(cWin[0], cWin[1], kWin[0], kWin[1]))
		if ov >= 0.50 {
			signals := []string{"ass_karaoke", "cross_ep_lyrics"}
			if kIsLearnedStyle {
				signals[0] = "saga_learned_style"
			}
			if mWin != nil && (overlapFraction(kWin[0], kWin[1], mWin[0], mWin[1]) >= 0.50 || overlapFraction(cWin[0], cWin[1], mWin[0], mWin[1]) >= 0.50) {
				signals = append(signals, "music_symbols")
			}
			start, end := kWin[0], kWin[1]
			if cWin[0] < start {
				start = cWin[0]
			}
			if cWin[1] > end {
				end = cWin[1]
			}
			if !isPlausibleEdWindow(evs, start, end, dur, preview, repeated, profile) {
				if !kIsLearnedStyle && (kWin[1]-kWin[0]) >= (cWin[1]-cWin[0]) {
					start, end = kWin[0], kWin[1]
				} else {
					start, end = cWin[0], cWin[1]
				}
			}
			seg = &SegmentDiagnosis{Start: start, End: end, Confidence: 0.95, Signals: signals}
		} else if !kIsLearnedStyle && (kWin[1]-kWin[0]) >= (cWin[1]-cWin[0]) {
			signals := []string{"ass_karaoke"}
			conf := 0.85
			if mWin != nil && overlapFraction(kWin[0], kWin[1], mWin[0], mWin[1]) >= 0.50 {
				signals = append(signals, "music_symbols")
				conf = 0.88
			}
			seg = &SegmentDiagnosis{Start: kWin[0], End: kWin[1], Confidence: conf, Signals: signals}
		} else {
			signals := []string{"cross_ep_lyrics"}
			conf := 0.88
			if mWin != nil && overlapFraction(cWin[0], cWin[1], mWin[0], mWin[1]) >= 0.50 {
				signals = append(signals, "music_symbols")
				conf = 0.91
			}
			seg = &SegmentDiagnosis{Start: cWin[0], End: cWin[1], Confidence: conf, Signals: signals}
		}
	} else if cWin != nil {
		signals := []string{"cross_ep_lyrics"}
		conf := 0.88
		if mWin != nil && overlapFraction(cWin[0], cWin[1], mWin[0], mWin[1]) >= 0.50 {
			signals = append(signals, "music_symbols")
			conf = 0.91
		}
		seg = &SegmentDiagnosis{Start: cWin[0], End: cWin[1], Confidence: conf, Signals: signals}
	} else if kWin != nil {
		sig := "ass_karaoke"
		if kIsLearnedStyle {
			sig = "saga_learned_style"
		}
		signals := []string{sig}
		conf := 0.85
		if mWin != nil && overlapFraction(kWin[0], kWin[1], mWin[0], mWin[1]) >= 0.50 {
			signals = append(signals, "music_symbols")
			conf = 0.88
		}
		seg = &SegmentDiagnosis{Start: kWin[0], End: kWin[1], Confidence: conf, Signals: signals}
	} else if mWin != nil {
		seg = &SegmentDiagnosis{Start: mWin[0], End: mWin[1], Confidence: 0.78, Signals: []string{"music_symbols"}}
	}

	if seg != nil && !isPlausibleEdWindow(evs, seg.Start, seg.End, dur, preview, repeated, profile) {
		seg = nil
	}

	if seg != nil {
		if preview != nil {
			bridgeEdToPreview(evs, seg, preview, dur, repeated, profile)
		} else if dur > seg.End && dur-seg.End <= 20.0 &&
			!hasDialogueOrPreviewBetween(evs, seg.End, dur, repeated, profile) &&
			ValidEdWindow(seg.Start, dur, dur) {
			// Si no hay preview ni diálogo después de la última línea del ED y faltan <=20s hasta el final,
			// extender el fin del ED hasta el final real del episodio (cubre el tail instrumental/endcard).
			seg.End = dur
		}
		return seg
	}

	// Si hay Preview, buscar hueco de diálogo justo antes de Preview.Start.
	if preview != nil && preview.Start > lo {
		if gap := subDialogueGapBefore(evs, lo, preview.Start, subEdPreviewGapMaxSec); gap != nil {
			if ValidEdWindow(gap[0], preview.Start, dur) {
				return &SegmentDiagnosis{
					Start:      gap[0],
					End:        preview.Start,
					Confidence: 0.70,
					Signals:    []string{"dialogue_gap_before_preview"},
				}
			}
		}
	}

	// Fallback: frase de cierre del episodio ("Continuará", "To be continued") seguida de hueco ED.
	if ed := edAfterToBeContinued(evs, lo, dur, preview, repeated, profile); ed != nil {
		return ed
	}
	return nil
}

func bridgeEdToPreview(evs []SubEvent, seg *SegmentDiagnosis, preview *SegmentDiagnosis, dur float64, repeated map[string]bool, profile SagaSkipProfile) {
	if seg == nil || preview == nil || preview.Start <= seg.End {
		return
	}
	gap := preview.Start - seg.End
	if gap > subEdPreviewBridgeMinSec && gap <= subEdPreviewBridgeMaxSec &&
		!hasDialogueBetween(evs, seg.End+0.05, preview.Start-0.05, repeated, profile) &&
		ValidEdWindow(seg.Start, preview.Start, dur) {
		seg.End = preview.Start
		seg.Signals = append(seg.Signals, "bridge_ed_to_preview")
	}
}

func isPlausibleEdWindow(evs []SubEvent, start, end, dur float64, preview *SegmentDiagnosis, repeated map[string]bool, profile SagaSkipProfile) bool {
	if !ValidEdWindow(start, end, dur) {
		return false
	}
	if preview != nil {
		if end > preview.Start+0.25 {
			return false
		}
		if preview.Start-end > subEdPreviewMaxGapSec {
			return false
		}
		return true
	}
	if dur-end > subEdMaxTailNoPreviewSec {
		return false
	}
	// Sin preview: rechazar candidatos claramente en mitad del episodio con diálogo sustancial posterior.
	// Toleramos tags cortos post-ED y previews no detectados de ~27-34s (ej. DBS EDs de 60s).
	dlgCount := 0
	dlgFirst := -1.0
	dlgLast := -1.0
	for _, e := range evs {
		if e.Start <= end+0.5 {
			continue
		}
		if e.Start > dur {
			break
		}
		if isNonDialogueEvent(e, repeated, profile) {
			continue
		}
		if episodeEndPhraseRe.MatchString(e.CleanText) ||
			previewPhraseRe.MatchString(e.CleanText) ||
			profile.matchesPreviewPhrase(normalizeLyricLine(e.CleanText)) {
			continue
		}
		dlgCount++
		if dlgFirst < 0 {
			dlgFirst = e.Start
		}
		if e.End > dlgLast {
			dlgLast = e.End
		}
	}
	if dlgCount > 0 {
		dlgSpan := dlgLast - dlgFirst
		if (dlgCount >= 10 && dlgSpan > 30.0) || (dlgCount >= 4 && dlgSpan > 35.0) || (dlgCount >= 2 && dlgSpan > 45.0) {
			return false
		}
	}
	return true
}

func subEdSpanOf(events []SubEvent, allEvs []SubEvent, dur float64, preview *SegmentDiagnosis, repeated map[string]bool, profile SagaSkipProfile) *[2]float64 {
	if len(events) == 0 {
		return nil
	}
	sorted := make([]SubEvent, len(events))
	copy(sorted, events)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Start < sorted[j].Start })

	var best *[2]float64
	bestSpan := -1.0
	clusterStart := sorted[0].Start
	clusterEnd := sorted[0].End
	flush := func() {
		s, e := clusterStart, clusterEnd
		if preview != nil && e > preview.Start {
			e = preview.Start
		}
		if !isPlausibleEdWindow(allEvs, s, e, dur, preview, repeated, profile) {
			return
		}
		span := e - s
		if span > bestSpan || (span == bestSpan && best != nil && s > best[0]) {
			bestSpan = span
			w := [2]float64{s, e}
			best = &w
		}
	}
	for _, e := range sorted[1:] {
		if e.Start-clusterEnd <= subClusterMergeGap {
			if e.End > clusterEnd {
				clusterEnd = e.End
			}
		} else {
			flush()
			clusterStart = e.Start
			clusterEnd = e.End
		}
	}
	flush()
	return best
}

func hasDialogueOrPreviewBetween(evs []SubEvent, loSec, hiSec float64, repeated map[string]bool, profile SagaSkipProfile) bool {
	for _, e := range evs {
		if e.Start >= hiSec {
			break
		}
		if e.Start < loSec {
			continue
		}
		if e.Format == "ass" && (previewStyleRe.MatchString(e.Style) || previewStyleRe.MatchString(e.Effect)) {
			return true
		}
		if e.CleanText != "" && (previewPhraseRe.MatchString(e.CleanText) || profile.matchesPreviewPhrase(normalizeLyricLine(e.CleanText))) {
			return true
		}
		if !isNonDialogueEvent(e, repeated, profile) {
			return true
		}
	}
	return false
}

func edAfterToBeContinued(evs []SubEvent, lo, dur float64, preview *SegmentDiagnosis, repeated map[string]bool, profile SagaSkipProfile) *SegmentDiagnosis {
	for i, e := range evs {
		if e.Start < lo || e.Start > dur || e.CleanText == "" {
			continue
		}
		if !episodeEndPhraseRe.MatchString(e.CleanText) {
			continue
		}
		gapStart := e.End
		gapEnd := dur
		if preview != nil && preview.Start > gapStart {
			gapEnd = preview.Start
		}
		for j := i + 1; j < len(evs); j++ {
			ne := evs[j]
			if ne.Start <= gapStart {
				continue
			}
			if ne.Start < gapEnd {
				gapEnd = ne.Start
			}
			break
		}
		if isPlausibleEdWindow(evs, gapStart, gapEnd, dur, preview, repeated, profile) {
			return &SegmentDiagnosis{
				Start:      gapStart,
				End:        gapEnd,
				Confidence: 0.72,
				Signals:    []string{"ed_after_to_be_continued"},
			}
		}
	}
	return nil
}

func diagnoseRecapSegment(evs []SubEvent, op *SegmentDiagnosis, repeated map[string]bool, epTitle string, profile SagaSkipProfile) *SegmentDiagnosis {
	searchFrom := 0.0
	if op != nil && op.End > 0 {
		searchFrom = op.End
	}
	searchLimit := searchFrom + subTitleSearchSec

	titleStart, titleFromCaps := findTitleCardStartWithOrigin(evs, searchFrom, searchLimit, op, repeated, epTitle)
	phraseStart, phraseIdx, learnedPhrase := findRecapPhrase(evs, math.Max(searchLimit, 420.0), op, titleStart, profile)

	// Caso A: placa de título post-OP (10s..180s después de Op.End).
	var caseA *SegmentDiagnosis
	if op != nil && titleStart > 0 && titleStart >= op.End {
		length := titleStart - op.End
		if length >= subRecapMinSec && length <= subRecapMaxSec {
			hasPhrase := phraseStart >= op.End-2 && phraseStart <= titleStart
			hasDialogue := hasDialogueBetween(evs, op.End, titleStart, repeated, profile)
			// Sin diálogo en el tramo (>45s) ni frase recap suele ser un cold-open de acción sin subs antes del título.
			// Además, un título inferido solo por MAYÚSCULAS exige que exista diálogo narrativo o frase recap entre OP y título.
			allow := hasPhrase || (hasDialogue && (!titleFromCaps || length <= 120.0)) || (!titleFromCaps && length <= 45.0)
			if allow {
				signals := []string{"title_card_after_op"}
				conf := 0.80
				if hasPhrase {
					sig := "recap_phrase"
					if learnedPhrase {
						sig = "saga_learned_recap_phrase"
						conf = 0.86
					} else {
						conf = 0.90
					}
					signals = append(signals, sig)
				}
				caseA = &SegmentDiagnosis{Start: op.End, End: titleStart, Confidence: conf, Signals: signals}
			}
		}
	}

	// Caso B: frase gatillo antes de OP (cold-open recap).
	var caseB *SegmentDiagnosis
	if op != nil && phraseStart >= 0 && phraseStart < op.Start {
		recapStart := expandPreOpRecapStart(evs, phraseIdx, op.Start, repeated, profile)
		length := op.Start - recapStart
		if length >= subRecapMinSec && length <= subRecapMaxSec {
			sig := "recap_phrase_before_op"
			conf := 0.82
			if learnedPhrase {
				sig = "saga_learned_recap_phrase"
				conf = 0.78
			}
			caseB = &SegmentDiagnosis{
				Start:      recapStart,
				End:        op.Start,
				Confidence: conf,
				Signals:    []string{sig},
			}
		}
	}

	if caseA != nil && caseB != nil {
		if caseB.Confidence > caseA.Confidence {
			return caseB
		}
		return caseA
	}
	if caseA != nil {
		return caseA
	}
	if caseB != nil {
		return caseB
	}

	// Caso C: frase gatillo sin placa clara post-OP (o sin OP).
	if phraseIdx >= 0 {
		start := phraseStart
		var maxEnd float64
		if op != nil {
			if phraseStart >= op.End-2 {
				if phraseStart <= op.End+15 ||
					(phraseStart <= op.End+subRecapSilentLeadInMaxSec && !hasDialogueBetween(evs, op.End, phraseStart, repeated, profile)) {
					start = op.End
				}
			} else if phraseStart < op.Start {
				maxEnd = op.Start
			} else {
				// phraseStart cae dentro del OP (>2s antes de op.End): solo rescatar si continúa tras op.End sin solapar el OP.
				if op.End-phraseStart <= subRecapBridgeGapSec && estimateRecapNarrativeEnd(evs, phraseIdx, phraseStart, 0) > op.End {
					start = op.End
				} else {
					return nil
				}
			}
		}
		sig := "recap_phrase"
		conf := 0.85
		if learnedPhrase {
			sig = "saga_learned_recap_phrase"
			conf = 0.78
		}
		if titleStart > start && titleStart-start >= subRecapMinSec && titleStart-start <= subRecapMaxSec &&
			(maxEnd == 0 || titleStart <= maxEnd) {
			return &SegmentDiagnosis{
				Start:      start,
				End:        titleStart,
				Confidence: conf,
				Signals:    []string{sig, "title_card"},
			}
		}
		end := estimateRecapNarrativeEnd(evs, phraseIdx, start, maxEnd)
		if op != nil && maxEnd > 0 && end > start && end < op.Start &&
			op.Start-end <= subRecapSilentBridgeGapSec && op.Start-start <= subRecapMaxSec &&
			!hasDialogueBetween(evs, end, op.Start, repeated, profile) {
			end = op.Start
		}
		if end > start && end-start >= subRecapMinSec && end-start <= subRecapMaxSec {
			if !learnedPhrase {
				conf = 0.75
			}
			return &SegmentDiagnosis{
				Start:      start,
				End:        end,
				Confidence: conf,
				Signals:    []string{sig},
			}
		}
	}

	return nil
}

// normalizeOpRecapOverlap recorta o descarta un Recap que se solapa con Op para
// garantizar intervalos no contradictorios.
func normalizeOpRecapOverlap(opStart, opEnd, recapStart, recapEnd float64) (float64, float64) {
	if opEnd <= 0 || recapEnd <= 0 || recapEnd <= recapStart || opEnd <= opStart {
		return recapStart, recapEnd
	}
	if recapStart >= opStart && recapEnd <= opEnd {
		return 0, 0
	}
	if recapStart < opStart && recapEnd > opEnd {
		postLen := recapEnd - opEnd
		preLen := opStart - recapStart
		if postLen >= preLen && postLen >= 1.0 {
			return opEnd, recapEnd
		}
		if preLen >= 1.0 {
			return recapStart, opStart
		}
		return 0, 0
	}
	if recapStart >= opStart && recapStart < opEnd && recapEnd > opEnd {
		if recapEnd-opEnd < 1.0 {
			return 0, 0
		}
		return opEnd, recapEnd
	}
	if recapStart < opStart && recapEnd > opStart && recapEnd <= opEnd {
		if opStart-recapStart < 1.0 {
			return 0, 0
		}
		return recapStart, opStart
	}
	return recapStart, recapEnd
}

// bridgeOpRecap normaliza solapes y cierra huecos silenciosos/sin diálogo (<= 25s,
// alineado con OPENING_MERGE_GAP_S del reproductor) entre OP y Recap en ambas direcciones.
func bridgeOpRecap(evs []SubEvent, opStart, opEnd, recapStart, recapEnd float64, repeated map[string]bool, profile SagaSkipProfile) (float64, float64) {
	recapStart, recapEnd = normalizeOpRecapOverlap(opStart, opEnd, recapStart, recapEnd)
	if opEnd <= 0 || recapEnd <= 0 || len(evs) == 0 {
		return recapStart, recapEnd
	}
	if recapStart > opEnd && recapStart-opEnd <= subRecapSilentBridgeGapSec &&
		!hasDialogueBetween(evs, opEnd, recapStart, repeated, profile) {
		recapStart = opEnd
	}
	if opStart > recapEnd && opStart-recapEnd <= subRecapSilentBridgeGapSec &&
		!hasDialogueBetween(evs, recapEnd, opStart, repeated, profile) {
		recapEnd = opStart
	}
	return recapStart, recapEnd
}

func findTitleCardStart(evs []SubEvent, from, limit float64, op *SegmentDiagnosis, repeated map[string]bool, epTitle string) float64 {
	start, _ := findTitleCardStartWithOrigin(evs, from, limit, op, repeated, epTitle)
	return start
}

func findTitleCardStartWithOrigin(evs []SubEvent, from, limit float64, op *SegmentDiagnosis, repeated map[string]bool, epTitle string) (float64, bool) {
	// Prioridad 1: estilo ASS explícito de título.
	best := -1.0
	for _, e := range evs {
		if e.Start < from || e.Start > limit || e.CleanText == "" {
			continue
		}
		if e.Format == "ass" && titleStyleRe.MatchString(e.Style) {
			if best < 0 || e.Start < best {
				best = e.Start
			}
		}
	}
	if best >= 0 {
		return best, false
	}

	// Prioridad 2: frase introductoria de título ("Hoy presentamos:") o match contra LibraryEpisode.Title.
	normEpTitle := normalizeLyricLine(epTitle)
	for _, e := range evs {
		if e.Start < from || e.Start > limit || e.IsKaraoke || e.HasMusic || e.CleanText == "" {
			continue
		}
		if op != nil && e.Start >= op.Start-1 && e.Start <= op.End+1 {
			continue
		}
		if len(repeated) > 0 && repeated[normalizeLyricLine(e.CleanText)] {
			continue
		}
		if titlePhraseRe.MatchString(e.CleanText) || matchesEpisodeTitle(e.CleanText, normEpTitle) {
			return e.Start, false
		}
	}

	// Prioridad 3: línea única (o en un único cluster temporal) en MAYÚSCULAS fuera de canciones.
	// Agrupar por cluster (<=5s) tolera capas/fades ASS duplicadas en el mismo instante sin perder unicidad.
	clusters := make(map[string]int)
	lastStart := make(map[string]float64)
	for _, e := range evs {
		if e.CleanText == "" || !isCapsTitleText(e.CleanText) {
			continue
		}
		if prev, ok := lastStart[e.CleanText]; !ok || math.Abs(e.Start-prev) > 5.0 {
			clusters[e.CleanText]++
			lastStart[e.CleanText] = e.Start
		}
	}
	for _, e := range evs {
		if e.Start < from || e.Start > limit || e.IsKaraoke || e.HasMusic {
			continue
		}
		if !isCapsTitleText(e.CleanText) || clusters[e.CleanText] != 1 {
			continue
		}
		if len(repeated) > 0 && repeated[normalizeLyricLine(e.CleanText)] {
			continue
		}
		if op != nil && e.Start >= op.Start-1 && e.Start <= op.End+1 {
			continue
		}
		if best < 0 || e.Start < best {
			best = e.Start
		}
	}
	return best, best >= 0
}

func matchesEpisodeTitle(cleanText, normEpTitle string) bool {
	if len([]rune(normEpTitle)) < 6 {
		return false
	}
	normLine := normalizeLyricLine(cleanText)
	if len([]rune(normLine)) < 6 {
		return false
	}
	if strings.Contains(normLine, normEpTitle) || strings.Contains(normEpTitle, normLine) {
		return true
	}
	return jaccardTokens(strings.Fields(normLine), strings.Fields(normEpTitle)) >= 0.65
}

func isCapsTitleText(text string) bool {
	trimmed := strings.TrimSpace(text)
	if strings.ContainsAny(trimmed, "¡¿?") || strings.HasSuffix(trimmed, ",") || strings.HasSuffix(trimmed, ";") {
		return false
	}
	letters := 0
	for _, r := range trimmed {
		if unicode.IsLetter(r) {
			if !unicode.IsUpper(r) {
				return false
			}
			letters++
		}
	}
	words := len(strings.Fields(trimmed))
	return letters >= 8 && words >= 2 && words <= 10
}

func findRecapPhrase(evs []SubEvent, limit float64, op *SegmentDiagnosis, titleStart float64, profile SagaSkipProfile) (float64, int, bool) {
	for i, e := range evs {
		if e.Start > limit {
			break
		}
		if e.IsKaraoke || e.HasMusic || e.CleanText == "" {
			continue
		}
		if recapPhraseRe.MatchString(e.CleanText) {
			return e.Start, i, false
		}
	}
	for i, e := range evs {
		if e.Start > limit {
			break
		}
		if e.IsKaraoke || e.HasMusic || e.CleanText == "" {
			continue
		}
		if !profile.matchesRecapPhrase(normalizeLyricLine(e.CleanText)) {
			continue
		}
		// Evitar falsos positivos de una frase aislada antes del OP sin bloque narrativo real.
		leadsToTitle := titleStart > e.Start && titleStart-e.Start >= subRecapMinSec
		leadsToOp := op != nil && e.Start < op.Start && op.Start-e.Start >= subRecapMinSec && (op.Start-e.End <= 5.0 || estimateRecapNarrativeEnd(evs, i, e.Start, op.Start)-e.Start >= subRecapMinSec)
		maxBound := 0.0
		if op != nil && e.Start < op.Start {
			maxBound = op.Start
		}
		hasNarrativeBlock := estimateRecapNarrativeEnd(evs, i, e.Start, maxBound)-e.Start >= subRecapMinSec
		if leadsToTitle || leadsToOp || hasNarrativeBlock {
			return e.Start, i, true
		}
	}
	return -1, -1, false
}

func estimateRecapNarrativeEnd(evs []SubEvent, startIdx int, start float64, maxEnd float64) float64 {
	baseStyle := evs[startIdx].Style
	lastEnd := evs[startIdx].End
	for i := startIdx + 1; i < len(evs); i++ {
		e := evs[i]
		if maxEnd > 0 && e.Start >= maxEnd {
			break
		}
		if e.Start-start > subRecapMaxSec {
			break
		}
		if e.IsKaraoke || e.HasMusic {
			break
		}
		if e.Start-lastEnd >= 7.0 {
			break
		}
		if baseStyle != "" && e.Style != "" && !strings.EqualFold(baseStyle, e.Style) && e.Start-start >= subRecapMinSec {
			break
		}
		if e.End > lastEnd {
			lastEnd = e.End
		}
	}
	if maxEnd > 0 && lastEnd > maxEnd {
		return maxEnd
	}
	return lastEnd
}

func diagnosePreviewSegment(evs []SubEvent, dur float64, edRepeated map[string]bool, profile SagaSkipProfile) *SegmentDiagnosis {
	return diagnosePreviewSegmentAfter(evs, dur, 0, edRepeated, profile)
}

func diagnosePreviewSegmentAfter(evs []SubEvent, dur float64, minStart float64, edRepeated map[string]bool, profile SagaSkipProfile) *SegmentDiagnosis {
	if len(evs) == 0 {
		return nil
	}
	endRef := dur
	if endRef <= 0 {
		endRef = evs[len(evs)-1].End
	}
	searchFrom := math.Max(0, endRef-subPreviewSearchSec)
	if minStart > searchFrom {
		searchFrom = minStart
	}

	matchPreview := func(e SubEvent) (styleMatch, phraseMatch, learnedMatch bool) {
		styleMatch = e.Format == "ass" && (previewStyleRe.MatchString(e.Style) || previewStyleRe.MatchString(e.Effect))
		if !e.IsKaraoke && !e.HasMusic && e.CleanText != "" {
			norm := normalizeLyricLine(e.CleanText)
			isEdLyric := len(edRepeated) > 0 && edRepeated[norm]
			if !isEdLyric {
				phraseMatch = previewPhraseRe.MatchString(e.CleanText)
				learnedMatch = profile.matchesPreviewPhrase(norm)
			}
		}
		return styleMatch, phraseMatch, learnedMatch
	}

	var matchIdxs []int
	for i, e := range evs {
		if e.Start < searchFrom {
			continue
		}
		sm, pm, lm := matchPreview(e)
		if sm || pm || lm {
			matchIdxs = append(matchIdxs, i)
		}
	}
	if len(matchIdxs) == 0 {
		return nil
	}

	// Anclar al ÚLTIMO bloque de preview válido cercano al EOF (en vez del primer match),
	// evitando que diálogos tempranos (ej. DBZ E110, Super E022/E027) cieguen al ED real.
	lastEvaluatedStart := len(evs)
	for k := len(matchIdxs) - 1; k >= 0; k-- {
		anchor := matchIdxs[k]
		if anchor >= lastEvaluatedStart {
			continue
		}

		hasStyle, hasPhrase, hasLearned := matchPreview(evs[anchor])
		start := evs[anchor].Start
		end := evs[anchor].End
		blockStartIdx := anchor
		blockEndIdx := anchor

		// Expandir hacia atrás dentro del bloque contiguo del avance (por ej. si la frase
		// gatillo "¡No te lo pierdas!" o "Próximamente en..." aparece al final del preview).
		for i := anchor - 1; i >= 0; i-- {
			e := evs[i]
			if e.Start < searchFrom {
				break
			}
			if e.IsKaraoke || e.HasMusic || e.CleanText == "" || episodeEndPhraseRe.MatchString(e.CleanText) {
				break
			}
			sm, pm, lm := matchPreview(e)
			isMatch := sm || pm || lm
			if !isMatch {
				if len(edRepeated) > 0 && edRepeated[normalizeLyricLine(e.CleanText)] {
					break
				}
				if e.Format == "ass" && (profile.hasEdStyle(e.Style) || isNonDialogueOverlayStyle(e.Style)) {
					break
				}
			}
			maxBackGap := 6.0
			if isMatch {
				maxBackGap = 10.0
			}
			if start-e.End > maxBackGap || end-e.Start > subPreviewMaxSec {
				break
			}
			if e.Start < start {
				start = e.Start
			}
			blockStartIdx = i
			hasStyle = hasStyle || sm
			hasPhrase = hasPhrase || pm
			hasLearned = hasLearned || lm
		}

		for i := anchor + 1; i < len(evs); i++ {
			e := evs[i]
			if e.IsKaraoke || e.HasMusic {
				break
			}
			if e.Start-end > 10.0 {
				break
			}
			if e.End-start > subPreviewMaxSec {
				break
			}
			if e.End > end {
				end = e.End
			}
			blockEndIdx = i
			sm, pm, lm := matchPreview(e)
			hasStyle = hasStyle || sm
			hasPhrase = hasPhrase || pm
			hasLearned = hasLearned || lm
		}

		lastEvaluatedStart = blockStartIdx

		if dur > 0 && end > dur {
			end = dur
		}
		span := end - start
		if span < subPreviewMinSec || span > subPreviewMaxSec {
			continue
		}
		if dur > 0 && endRef-end > subPreviewMaxTailAfterSec {
			continue
		}

		// Rechazar un candidato a preview si la canción de ED aparece después de él.
		edAfter := false
		edRepAfterCount := 0
		for i := blockEndIdx + 1; i < len(evs); i++ {
			e := evs[i]
			if e.Start < end-0.25 {
				continue
			}
			if e.IsKaraoke || (e.Format == "ass" && profile.hasEdStyle(e.Style)) {
				edAfter = true
				break
			}
			if len(edRepeated) > 0 && edRepeated[normalizeLyricLine(e.CleanText)] {
				edRepAfterCount++
				if edRepAfterCount >= 2 {
					edAfter = true
					break
				}
			}
		}
		if edAfter {
			continue
		}

		var signals []string
		if hasStyle {
			signals = append(signals, "preview_style")
		}
		if hasPhrase {
			signals = append(signals, "preview_phrase")
		}
		if hasLearned {
			signals = append(signals, "saga_learned_preview_phrase")
		}
		conf := 0.82
		if hasStyle && (hasPhrase || hasLearned) {
			conf = 0.88
		}
		return &SegmentDiagnosis{
			Start:      start,
			End:        end,
			Confidence: conf,
			Signals:    signals,
		}
	}

	return nil
}

func subSpanOf(events []SubEvent) *[2]float64 {
	if len(events) == 0 {
		return nil
	}
	sorted := make([]SubEvent, len(events))
	copy(sorted, events)
	sort.SliceStable(sorted, func(i, j int) bool { return sorted[i].Start < sorted[j].Start })

	var best *[2]float64
	bestSpan := -1.0
	clusterStart := sorted[0].Start
	clusterEnd := sorted[0].End
	flush := func() {
		if span := clusterEnd - clusterStart; span > bestSpan {
			bestSpan = span
			w := [2]float64{clusterStart, clusterEnd}
			best = &w
		}
	}
	for _, e := range sorted[1:] {
		if e.Start-clusterEnd <= subClusterMergeGap {
			if e.End > clusterEnd {
				clusterEnd = e.End
			}
		} else {
			flush()
			clusterStart = e.Start
			clusterEnd = e.End
		}
	}
	flush()
	return best
}

func isNonDialogueOverlayStyle(style string) bool {
	if style == "" {
		return false
	}
	return overlayStyleRe.MatchString(style) || titleStyleRe.MatchString(style) || karaokeStyleRe.MatchString(style) || previewStyleRe.MatchString(style)
}

func isNonDialogueEvent(e SubEvent, repeated map[string]bool, profile SagaSkipProfile) bool {
	if e.IsKaraoke || e.HasMusic || e.CleanText == "" {
		return true
	}
	if e.Format == "ass" && (isNonDialogueOverlayStyle(e.Style) || profile.hasOpStyle(e.Style) || profile.hasEdStyle(e.Style)) {
		return true
	}
	if len(repeated) > 0 && repeated[normalizeLyricLine(e.CleanText)] {
		return true
	}
	return false
}

func hasDialogueBefore(evs []SubEvent, limitSec float64, repeated map[string]bool, profile SagaSkipProfile) bool {
	for _, e := range evs {
		if e.Start >= limitSec-0.25 {
			break
		}
		if e.Start < 0 {
			continue
		}
		if !isNonDialogueEvent(e, repeated, profile) {
			return true
		}
	}
	return false
}

func hasDialogueBetween(evs []SubEvent, loSec, hiSec float64, repeated map[string]bool, profile SagaSkipProfile) bool {
	for _, e := range evs {
		if e.Start >= hiSec {
			break
		}
		if e.Start < loSec {
			continue
		}
		if !isNonDialogueEvent(e, repeated, profile) {
			return true
		}
	}
	return false
}

func expandPreOpRecapStart(evs []SubEvent, phraseIdx int, opStart float64, repeated map[string]bool, profile SagaSkipProfile) float64 {
	if phraseIdx < 0 || phraseIdx >= len(evs) {
		return 0
	}
	blockStart := evs[phraseIdx].Start
	for i := phraseIdx - 1; i >= 0; i-- {
		e := evs[i]
		if e.Start < 0 || e.Start >= opStart {
			continue
		}
		if isNonDialogueEvent(e, repeated, profile) {
			continue
		}
		if blockStart-e.End > 6.0 {
			break
		}
		blockStart = e.Start
	}
	if blockStart > 0 && blockStart <= 2.5 && !hasDialogueBefore(evs, blockStart, repeated, profile) {
		return 0
	}
	return blockStart
}

func subDialogueGap(events []SubEvent, fromSec, toSec float64) *[2]float64 {
	var dlg []SubEvent
	for _, e := range events {
		if !e.IsKaraoke && !e.HasMusic && e.CleanText != "" &&
			!(e.Format == "ass" && isNonDialogueOverlayStyle(e.Style)) &&
			e.End >= fromSec && e.Start <= toSec {
			dlg = append(dlg, e)
		}
	}
	if len(dlg) == 0 {
		return nil
	}
	sort.SliceStable(dlg, func(i, j int) bool { return dlg[i].Start < dlg[j].Start })

	// En zona OP (fromSec == 0): si el silencio inicial [0, firstDlg] supera 130s
	// (ej. OP 0..108s + lead-in mudo = 131..165s en Dragon Ball), NO saltar ese
	// bloque para devolver otro hueco a mitad del episodio (min 4..8); devolver nil
	// para que Paso 2 audio resuelva el OP exacto.
	if fromSec == 0 && dlg[0].Start > subOpDialogueGapMaxLeadIn {
		return nil
	}

	var best *[2]float64
	bestGap := subMinDialogueGap
	prevEnd := fromSec
	for _, e := range dlg {
		if fromSec == 0 && prevEnd > subOpDialogueGapMaxStart {
			break
		}
		if gap := e.Start - prevEnd; gap >= bestGap && gap <= 130.0 {
			bestGap = gap
			w := [2]float64{prevEnd, e.Start}
			best = &w
		}
		if e.End > prevEnd {
			prevEnd = e.End
		}
	}
	return best
}

func subDialogueGapBefore(events []SubEvent, fromSec, limitSec, maxTailGap float64) *[2]float64 {
	var dlg []SubEvent
	for _, e := range events {
		if !e.IsKaraoke && !e.HasMusic && e.CleanText != "" &&
			!(e.Format == "ass" && isNonDialogueOverlayStyle(e.Style)) &&
			e.End >= fromSec && e.Start <= limitSec {
			dlg = append(dlg, e)
		}
	}
	sort.SliceStable(dlg, func(i, j int) bool { return dlg[i].Start < dlg[j].Start })

	prevEnd := fromSec
	var best *[2]float64
	bestGap := 55.0
	for _, e := range dlg {
		if gap := e.Start - prevEnd; gap >= bestGap && gap <= 130.0 && math.Abs(limitSec-e.Start) <= maxTailGap {
			bestGap = gap
			w := [2]float64{prevEnd, e.Start}
			best = &w
		}
		if e.End > prevEnd {
			prevEnd = e.End
		}
	}
	// También chequear el hueco desde el último diálogo hasta limitSec (Preview.Start).
	if gap := limitSec - prevEnd; gap >= bestGap && gap <= 130.0 {
		w := [2]float64{prevEnd, limitSec}
		best = &w
	}
	return best
}
