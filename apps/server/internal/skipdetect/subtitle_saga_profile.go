package skipdetect

import (
	"math"
	"regexp"
	"sort"
	"strings"
	"unicode"
)

type sagaGroup struct {
	Key      string
	Episodes []episodeFile
}

var songStyleHintRe = regexp.MustCompile(`(?i)(cancion|lyric|romaji|kanji|intro|outro|cierre|apertura|theme|tema)`)

var genericSubStyles = map[string]bool{
	"default":      true,
	"dialogue":     true,
	"dialogues":    true,
	"dialog":       true,
	"dialogs":      true,
	"dialogo":      true,
	"dialogos":     true,
	"normal":       true,
	"main":         true,
	"base":         true,
	"standard":     true,
	"estandar":     true,
	"text":         true,
	"texto":        true,
	"sub":          true,
	"subs":         true,
	"subtitle":     true,
	"subtitles":    true,
	"subtitulo":    true,
	"subtitulos":   true,
	"espanol":      true,
	"spanish":      true,
	"latino":       true,
	"castellano":   true,
	"english":      true,
	"ingles":       true,
	"narrador":     true,
	"narrator":     true,
	"narration":    true,
	"narracion":    true,
	"voz":          true,
	"voice":        true,
	"pensamiento":  true,
	"pensamientos": true,
	"thought":      true,
	"thoughts":     true,
	"italic":       true,
	"italics":      true,
	"cursiva":      true,
	"cursivas":     true,
	"flashback":    true,
	"top":          true,
	"bottom":       true,
	"arriba":       true,
	"abajo":        true,
	"alt":          true,
	"secondary":    true,
	"secundario":   true,
	"sign":         true,
	"signs":        true,
	"cartel":       true,
	"carteles":     true,
	"letrero":      true,
	"letreros":     true,
	"rotulo":       true,
	"rotulos":      true,
	"titulo":       true,
	"titulos":      true,
	"title":        true,
	"titles":       true,
	"preview":      true,
	"next":         true,
	"avance":       true,
	"adelanto":     true,
	"credit":       true,
	"credits":      true,
	"credito":      true,
	"creditos":     true,
	"staff":        true,
	"note":         true,
	"notes":        true,
	"nota":         true,
	"notas":        true,
}

var genericSubStyleTokens = map[string]bool{
	"default":    true,
	"dialogue":   true,
	"dialogues":  true,
	"dialog":     true,
	"dialogs":    true,
	"dialogo":    true,
	"dialogos":   true,
	"subtitle":   true,
	"subtitles":  true,
	"subtitulo":  true,
	"subtitulos": true,
	"espanol":    true,
	"spanish":    true,
	"latino":     true,
	"castellano": true,
	"narrador":   true,
	"narrator":   true,
	"narration":  true,
	"narracion":  true,
	"italic":     true,
	"italics":    true,
	"cursiva":    true,
	"cursivas":   true,
	"sign":       true,
	"signs":      true,
	"cartel":     true,
	"carteles":   true,
	"credit":     true,
	"credits":    true,
	"credito":    true,
	"creditos":   true,
	"preview":    true,
	"avance":     true,
	"adelanto":   true,
	"titulo":     true,
	"titulos":    true,
	"title":      true,
	"titles":     true,
}

func foldLatinDiacritics(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		switch r {
		case 'á', 'à', 'ä', 'â', 'ã', 'å':
			b.WriteByte('a')
		case 'é', 'è', 'ë', 'ê':
			b.WriteByte('e')
		case 'í', 'ì', 'ï', 'î':
			b.WriteByte('i')
		case 'ó', 'ò', 'ö', 'ô', 'õ':
			b.WriteByte('o')
		case 'ú', 'ù', 'ü', 'û':
			b.WriteByte('u')
		case 'ñ':
			b.WriteByte('n')
		case 'ç':
			b.WriteByte('c')
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func isGenericSubStyle(style string) bool {
	folded := foldLatinDiacritics(style)
	if folded == "" {
		return false
	}
	if genericSubStyles[folded] {
		return true
	}
	if karaokeStyleRe.MatchString(style) || songStyleHintRe.MatchString(folded) {
		return false
	}
	tokens := strings.FieldsFunc(folded, func(r rune) bool {
		return !unicode.IsLetter(r) && !unicode.IsDigit(r)
	})
	for _, tok := range tokens {
		if genericSubStyleTokens[tok] {
			return true
		}
	}
	return false
}

func groupEpisodesBySaga(episodes []episodeFile) []sagaGroup {
	var groups []sagaGroup
	idxByKey := make(map[string]int)
	for _, ep := range episodes {
		key := strings.TrimSpace(ep.SagaKey)
		if key == "" {
			key = "default"
		}
		idx, ok := idxByKey[key]
		if !ok {
			idx = len(groups)
			idxByKey[key] = idx
			groups = append(groups, sagaGroup{Key: key})
		}
		groups[idx].Episodes = append(groups[idx].Episodes, ep)
	}
	return groups
}

// buildSagaProfile inspecciona los episodios con subtítulos de una misma saga
// (priorizando desde el 2° episodio en adelante) para aprender estilos ASS de OP/ED,
// frases repetidas de apertura/cierre (Recap/Preview) y duraciones típicas.
func buildSagaProfile(
	sagaKey string,
	sagaEps []episodeFile,
	eventsByEp map[int][]SubEvent,
	opRepeated map[int]map[string]bool,
	edRepeated map[int]map[string]bool,
) SagaSkipProfile {
	profile := SagaSkipProfile{SagaKey: sagaKey}

	var withSubs []episodeFile
	for _, ep := range sagaEps {
		if len(eventsByEp[ep.EpisodeNumber]) > 0 {
			withSubs = append(withSubs, ep)
		}
	}
	if len(withSubs) == 0 {
		return profile
	}

	// Priorizar desde el 2° episodio de la saga (el ep 1 suele omitir recap o tener formato especial).
	ordered := make([]episodeFile, 0, len(withSubs))
	if len(withSubs) > 1 {
		ordered = append(ordered, withSubs[1:]...)
		ordered = append(ordered, withSubs[0])
	} else {
		ordered = append(ordered, withSubs[0])
	}
	for i := 0; i < len(ordered) && len(profile.SampleEpisodes) < 6; i++ {
		profile.SampleEpisodes = append(profile.SampleEpisodes, ordered[i].EpisodeNumber)
	}

	// Líneas y estilos que aparecen en el cuerpo principal del episodio (fuera de zonas OP/ED)
	// para no aprender frases de diálogo comunes ni estilos de diálogo normal (ej. "Diálogos",
	// "Gokuh", "Español") como triggers de recap/preview o estilos OP/ED.
	bodyLines := make(map[string]bool)
	totalBodyEvents := 0
	totalStyleBodyEvents := make(map[string]int)
	maxEpStyleBodyEvents := make(map[string]int)
	for _, ep := range withSubs {
		evs := eventsByEp[ep.EpisodeNumber]
		bodyEnd := 1440.0 - subEdZoneSec
		if ep.Duration > 0 {
			bodyEnd = math.Max(subOpZoneSec, ep.Duration-subEdZoneSec)
		}
		epStyleCounts := make(map[string]int)
		for _, e := range evs {
			if e.Start > subOpZoneSec && e.Start < bodyEnd {
				if norm := normalizeLyricLine(e.CleanText); norm != "" {
					bodyLines[norm] = true
				}
				if e.Format == "ass" && !e.IsKaraoke && !e.HasMusic && e.CleanText != "" {
					if sl := strings.ToLower(strings.TrimSpace(e.Style)); sl != "" {
						totalBodyEvents++
						totalStyleBodyEvents[sl]++
						epStyleCounts[sl]++
					}
				}
			}
		}
		for sl, cnt := range epStyleCounts {
			if cnt > maxEpStyleBodyEvents[sl] {
				maxEpStyleBodyEvents[sl] = cnt
			}
		}
	}

	isBodyDialogueStyle := func(sl string) bool {
		cnt := totalStyleBodyEvents[sl]
		if cnt == 0 {
			return false
		}
		if maxEpStyleBodyEvents[sl] > 10 || float64(cnt)/float64(len(withSubs)) > 10.0 {
			return true
		}
		if totalBodyEvents > 0 && cnt >= 2 && float64(cnt)/float64(totalBodyEvents) > 0.10 {
			return true
		}
		return false
	}

	opStyleEps := make(map[string]map[int]bool)
	edStyleEps := make(map[string]map[int]bool)
	styleOrig := make(map[string]string)

	recapLineEps := make(map[string]map[int]bool)
	previewLineEps := make(map[string]map[int]bool)

	for _, ep := range withSubs {
		epNum := ep.EpisodeNumber
		evs := eventsByEp[epNum]
		opRep := opRepeated[epNum]
		edRep := edRepeated[epNum]

		edLo := -1.0
		if ep.Duration > 0 {
			edLo = math.Max(0, ep.Duration-subEdZoneSec)
		}
		previewLo := -1.0
		if ep.Duration > 0 {
			previewLo = math.Max(0, ep.Duration-subPreviewSearchSec)
		} else if len(evs) > 0 {
			previewLo = math.Max(0, evs[len(evs)-1].End-subPreviewSearchSec)
		}

		// Si el episodio tiene una canción/karaoke de ED explícita (IsKaraoke, HasMusic o estilo ASS no genérico ni de diálogo),
		// cualquier línea posterior no-karaoke es parte del epílogo/preview, no letra del ED.
		edSongEnd := -1.0
		if edLo >= 0 {
			for _, e := range evs {
				if e.Start < edLo || e.Start > ep.Duration {
					continue
				}
				isPreviewEv := (e.Format == "ass" && (previewStyleRe.MatchString(e.Style) || previewStyleRe.MatchString(e.Effect))) ||
					previewPhraseRe.MatchString(e.CleanText)
				if isPreviewEv {
					continue
				}
				sl := strings.ToLower(strings.TrimSpace(e.Style))
				if e.IsKaraoke || e.HasMusic || (e.Format == "ass" && sl != "" && !isGenericSubStyle(sl) && !isBodyDialogueStyle(sl) && edRep[normalizeLyricLine(e.CleanText)]) {
					if e.End > edSongEnd {
						edSongEnd = e.End
					}
				}
			}
		}

		seenRecap := make(map[string]bool)
		seenPreview := make(map[string]bool)

		for _, e := range evs {
			norm := normalizeLyricLine(e.CleanText)
			styleLower := strings.ToLower(strings.TrimSpace(e.Style))

			// Zona OP
			if e.Start >= 0 && e.Start <= subOpZoneSec {
				if e.Format == "ass" && styleLower != "" && !isGenericSubStyle(styleLower) && !isBodyDialogueStyle(styleLower) && (opRep[norm] || e.IsKaraoke) {
					if opStyleEps[styleLower] == nil {
						opStyleEps[styleLower] = make(map[int]bool)
					}
					opStyleEps[styleLower][epNum] = true
					if styleOrig[styleLower] == "" {
						styleOrig[styleLower] = strings.TrimSpace(e.Style)
					}
				}
				if !e.IsKaraoke && !e.HasMusic && !opRep[norm] && !bodyLines[norm] && len([]rune(norm)) >= 8 && !seenRecap[norm] {
					words := len(strings.Fields(norm))
					if words >= 2 && words <= 14 {
						seenRecap[norm] = true
						if recapLineEps[norm] == nil {
							recapLineEps[norm] = make(map[int]bool)
						}
						recapLineEps[norm][epNum] = true
					}
				}
			}

			isKnownPreview := (e.Format == "ass" && (previewStyleRe.MatchString(e.Style) || previewStyleRe.MatchString(e.Effect))) ||
				previewPhraseRe.MatchString(e.CleanText)
			afterEdSong := edSongEnd > 0 && e.Start >= edSongEnd && !e.IsKaraoke && !e.HasMusic

			// Zona ED
			if edLo >= 0 && e.Start >= edLo && e.Start <= ep.Duration {
				if !isKnownPreview && !afterEdSong && e.Format == "ass" && styleLower != "" && !isGenericSubStyle(styleLower) && !isBodyDialogueStyle(styleLower) && (edRep[norm] || e.IsKaraoke) {
					if edStyleEps[styleLower] == nil {
						edStyleEps[styleLower] = make(map[int]bool)
					}
					edStyleEps[styleLower][epNum] = true
					if styleOrig[styleLower] == "" {
						styleOrig[styleLower] = strings.TrimSpace(e.Style)
					}
				}
			}

			// Zona Preview
			if previewLo >= 0 && e.Start >= previewLo {
				if (afterEdSong || isKnownPreview) && edRep != nil {
					delete(edRep, norm)
				}
				if !e.IsKaraoke && !e.HasMusic && (!edRep[norm] || afterEdSong || isKnownPreview) && !bodyLines[norm] && !episodeEndPhraseRe.MatchString(e.CleanText) && len([]rune(norm)) >= 6 && !seenPreview[norm] {
					words := len(strings.Fields(norm))
					if words >= 2 && words <= 16 {
						seenPreview[norm] = true
						if previewLineEps[norm] == nil {
							previewLineEps[norm] = make(map[int]bool)
						}
						previewLineEps[norm][epNum] = true
					}
				}
			}
		}
	}

	minStyleEps := 2
	if len(withSubs) == 1 {
		minStyleEps = 1
	}
	for sl, eps := range opStyleEps {
		if len(eps) >= minStyleEps {
			profile.OpStyles = append(profile.OpStyles, styleOrig[sl])
		}
	}
	for sl, eps := range edStyleEps {
		if len(eps) >= minStyleEps {
			profile.EdStyles = append(profile.EdStyles, styleOrig[sl])
		}
	}
	sort.Strings(profile.OpStyles)
	sort.Strings(profile.EdStyles)

	if len(withSubs) >= 2 {
		minRecapEps := 2
		if len(withSubs) >= 3 {
			minRecapEps = 3
		}
		for norm, eps := range recapLineEps {
			if len(eps) >= minRecapEps || (len(eps) >= 2 && recapPhraseRe.MatchString(norm)) {
				profile.RecapPhrases = append(profile.RecapPhrases, norm)
			}
		}
		for norm, eps := range previewLineEps {
			if len(eps) >= 2 {
				profile.PreviewPhrases = append(profile.PreviewPhrases, norm)
			}
		}
		sort.Strings(profile.RecapPhrases)
		sort.Strings(profile.PreviewPhrases)
	}

	return profile
}

func (p SagaSkipProfile) hasOpStyle(style string) bool {
	s := strings.TrimSpace(style)
	if s == "" {
		return false
	}
	for _, st := range p.OpStyles {
		if strings.EqualFold(st, s) {
			return true
		}
	}
	return false
}

func (p SagaSkipProfile) hasEdStyle(style string) bool {
	s := strings.TrimSpace(style)
	if s == "" {
		return false
	}
	for _, st := range p.EdStyles {
		if strings.EqualFold(st, s) {
			return true
		}
	}
	return false
}

func (p SagaSkipProfile) matchesRecapPhrase(norm string) bool {
	for _, ph := range p.RecapPhrases {
		if norm == ph {
			return true
		}
	}
	return false
}

func (p SagaSkipProfile) matchesPreviewPhrase(norm string) bool {
	for _, ph := range p.PreviewPhrases {
		if norm == ph {
			return true
		}
	}
	return false
}
