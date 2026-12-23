package skipdetect

import (
	"bufio"
	"io"
	"math"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// SubEvent es una línea/cue de subtítulo normalizada entre formatos (ASS, SRT, VTT).
type SubEvent struct {
	Start, End float64
	Style      string
	Effect     string
	Text       string // texto original (conserva tags ASS como \k)
	CleanText  string // sin tags ASS {...} ni HTML <...>, espacios normalizados
	Format     string // "ass" | "srt" | "vtt"
	IsKaraoke  bool
	HasMusic   bool
}

var (
	assDrawingBlockRe = regexp.MustCompile(`(?s)\{[^}]*\\p[1-9]\d*(?:[^a-zA-Z0-9}][^}]*)?\}.*?(?:\{[^}]*\\p0(?:[^a-zA-Z0-9}][^}]*)?\}|$)`)
	assTagStripRe     = regexp.MustCompile(`\{[^}]*\}`)
	srtAssTagStripRe  = regexp.MustCompile(`\{\\[^}]*\}`)
	htmlTagStripRe    = regexp.MustCompile(`<[^>]*>`)
	assBreakRe        = regexp.MustCompile(`\\[Nn]|\\h`)
	multiSpaceRe      = regexp.MustCompile(`\s+`)
	musicMarkerRe     = regexp.MustCompile(`(?i)(♪|♫|♬|\[\s*(m[uú]sica|music|song|opening|ending)\s*\]|\(\s*(m[uú]sica|music|canci[oó]n|song|opening|ending)\s*\))`)
)

// ParseSubtitlesByExt despacha al parser correspondiente según la extensión (.ass/.ssa/.srt/.vtt).
func ParseSubtitlesByExt(r io.Reader, ext string) []SubEvent {
	switch strings.ToLower(strings.TrimPrefix(strings.TrimSpace(ext), ".")) {
	case "ass", "ssa":
		return ParseASSEvents(r)
	case "srt":
		return ParseSRTEvents(r)
	case "vtt":
		return ParseVTTEvents(r)
	default:
		return nil
	}
}

// ParseASSEvents parsea el bloque [Events] de un archivo ASS/SSA a SubEvent.
func ParseASSEvents(r io.Reader) []SubEvent {
	var events []SubEvent
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	inEvents := false
	idxStart, idxEnd, idxStyle, idxEffect, idxText, nfields := -1, -1, -1, -1, -1, 0

	for scanner.Scan() {
		line := strings.TrimSpace(strings.TrimPrefix(scanner.Text(), "\ufeff"))
		if strings.HasPrefix(line, "[") {
			inEvents = strings.EqualFold(line, "[Events]")
			continue
		}
		if !inEvents {
			continue
		}
		if strings.HasPrefix(strings.ToLower(line), "format:") {
			cols := strings.Split(strings.TrimSpace(line[len("Format:"):]), ",")
			nfields = len(cols)
			for i, c := range cols {
				switch strings.ToLower(strings.TrimSpace(c)) {
				case "start":
					idxStart = i
				case "end":
					idxEnd = i
				case "style":
					idxStyle = i
				case "effect":
					idxEffect = i
				case "text":
					idxText = i
				}
			}
			continue
		}
		if !strings.HasPrefix(strings.ToLower(line), "dialogue:") || idxStart < 0 || idxEnd < 0 || idxText < 0 || nfields <= 0 {
			continue
		}

		body := strings.TrimSpace(line[len("Dialogue:"):])
		parts := strings.SplitN(body, ",", nfields)
		if len(parts) < nfields {
			continue
		}

		start, ok1 := parseASSTime(parts[idxStart])
		end, ok2 := parseASSTime(parts[idxEnd])
		if !ok1 || !ok2 || start < 0 || end < start {
			continue
		}
		var style, effect string
		if idxStyle >= 0 && idxStyle < len(parts) {
			style = strings.TrimSpace(parts[idxStyle])
		}
		if idxEffect >= 0 && idxEffect < len(parts) {
			effect = strings.TrimSpace(parts[idxEffect])
		}
		rawText := parts[idxText]
		clean := cleanSubText(rawText, true)
		isKara := karaokeStyleRe.MatchString(style) || karaokeStyleRe.MatchString(effect) || karaokeTagRe.MatchString(rawText)
		if clean == "" && !isKara && (end == start || assDrawingBlockRe.MatchString(rawText)) {
			continue
		}
		events = append(events, SubEvent{
			Start:     start,
			End:       end,
			Style:     style,
			Effect:    effect,
			Text:      rawText,
			CleanText: clean,
			Format:    "ass",
			IsKaraoke: isKara,
			HasMusic:  hasMusicMarker(clean),
		})
	}
	sort.SliceStable(events, func(i, j int) bool {
		if events[i].Start != events[j].Start {
			return events[i].Start < events[j].Start
		}
		return events[i].End < events[j].End
	})
	return events
}

// ParseSRTEvents parsea cues SubRip (.srt) a SubEvent.
func ParseSRTEvents(r io.Reader) []SubEvent {
	return parseTimedCueSubtitles(r, "srt")
}

// ParseVTTEvents parsea cues WebVTT (.vtt) a SubEvent.
func ParseVTTEvents(r io.Reader) []SubEvent {
	return parseTimedCueSubtitles(r, "vtt")
}

func parseTimedCueSubtitles(r io.Reader, format string) []SubEvent {
	var events []SubEvent
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)

	var (
		inCue      bool
		skipBlock  bool
		curStart   float64
		curEnd     float64
		textLines  []string
	)

	flushCue := func() {
		if !inCue {
			return
		}
		raw := strings.Join(textLines, "\n")
		clean := cleanSubText(raw, false)
		if clean != "" || curEnd > curStart {
			events = append(events, SubEvent{
				Start:     curStart,
				End:       curEnd,
				Text:      raw,
				CleanText: clean,
				Format:    format,
				HasMusic:  hasMusicMarker(clean),
			})
		}
		inCue = false
		textLines = nil
	}

	firstLine := true
	for scanner.Scan() {
		line := strings.TrimRight(scanner.Text(), "\r")
		if firstLine {
			line = strings.TrimPrefix(line, "\ufeff")
			firstLine = false
			if format == "vtt" && strings.HasPrefix(strings.ToUpper(strings.TrimSpace(line)), "WEBVTT") {
				continue
			}
		}

		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			flushCue()
			skipBlock = false
			continue
		}

		if skipBlock {
			continue
		}

		if format == "vtt" && !inCue {
			upper := strings.ToUpper(trimmed)
			if upper == "NOTE" || strings.HasPrefix(upper, "NOTE ") ||
				upper == "STYLE" || strings.HasPrefix(upper, "STYLE ") ||
				upper == "REGION" || strings.HasPrefix(upper, "REGION ") {
				skipBlock = true
				continue
			}
		}

		if strings.Contains(trimmed, "-->") {
			if start, end, ok := parseCueTimingLine(trimmed); ok {
				flushCue()
				inCue = true
				curStart = start
				curEnd = end
				continue
			}
		}

		if inCue {
			textLines = append(textLines, trimmed)
		}
		// Si !inCue y no tiene "-->", suele ser el número de índice del cue SRT/VTT; se ignora.
	}
	flushCue()
	sort.SliceStable(events, func(i, j int) bool {
		if events[i].Start != events[j].Start {
			return events[i].Start < events[j].Start
		}
		return events[i].End < events[j].End
	})
	return events
}

// parseCueTimingLine parsea líneas "00:01:23,450 --> 00:01:26,000 [settings]".
func parseCueTimingLine(line string) (float64, float64, bool) {
	parts := strings.SplitN(line, "-->", 2)
	if len(parts) != 2 {
		return 0, 0, false
	}
	startStr := strings.Fields(strings.TrimSpace(parts[0]))
	endFields := strings.Fields(strings.TrimSpace(parts[1]))
	if len(startStr) == 0 || len(endFields) == 0 {
		return 0, 0, false
	}
	start, ok1 := parseCueTimestamp(startStr[0])
	end, ok2 := parseCueTimestamp(endFields[0])
	if !ok1 || !ok2 || end < start {
		return 0, 0, false
	}
	return start, end, true
}

// parseCueTimestamp soporta "HH:MM:SS,mmm", "HH:MM:SS.mmm" y "MM:SS.mmm".
func parseCueTimestamp(s string) (float64, bool) {
	s = strings.ReplaceAll(strings.TrimSpace(s), ",", ".")
	if strings.HasPrefix(s, "-") {
		return 0, false
	}
	parts := strings.Split(s, ":")
	switch len(parts) {
	case 2:
		if strings.HasPrefix(strings.TrimSpace(parts[0]), "-") || strings.HasPrefix(strings.TrimSpace(parts[1]), "-") {
			return 0, false
		}
		m, err1 := strconv.Atoi(parts[0])
		sec, err2 := strconv.ParseFloat(parts[1], 64)
		if err1 != nil || err2 != nil || m < 0 || sec < 0 || sec >= 60 || math.IsNaN(sec) || math.IsInf(sec, 0) {
			return 0, false
		}
		return float64(m)*60 + sec, true
	case 3:
		if strings.HasPrefix(strings.TrimSpace(parts[0]), "-") || strings.HasPrefix(strings.TrimSpace(parts[1]), "-") || strings.HasPrefix(strings.TrimSpace(parts[2]), "-") {
			return 0, false
		}
		h, err1 := strconv.Atoi(parts[0])
		m, err2 := strconv.Atoi(parts[1])
		sec, err3 := strconv.ParseFloat(parts[2], 64)
		if err1 != nil || err2 != nil || err3 != nil || h < 0 || m < 0 || m >= 60 || sec < 0 || sec >= 60 || math.IsNaN(sec) || math.IsInf(sec, 0) {
			return 0, false
		}
		return float64(h)*3600 + float64(m)*60 + sec, true
	default:
		return 0, false
	}
}

func cleanSubText(raw string, isASS bool) string {
	s := raw
	if isASS {
		s = assDrawingBlockRe.ReplaceAllString(s, "")
		s = assTagStripRe.ReplaceAllString(s, "")
		s = assBreakRe.ReplaceAllString(s, " ")
	} else {
		s = srtAssTagStripRe.ReplaceAllString(s, "")
		s = htmlTagStripRe.ReplaceAllString(s, "")
	}
	s = strings.ReplaceAll(s, "\r", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	return strings.TrimSpace(multiSpaceRe.ReplaceAllString(s, " "))
}

func hasMusicMarker(clean string) bool {
	return clean != "" && musicMarkerRe.MatchString(clean)
}
