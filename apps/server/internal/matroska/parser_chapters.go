package matroska

import (
	"bytes"
	"errors"
	"io"
	"sort"
)

// parseChapters parses chapter information from the Matroska file.
//
// The Chapters element contains information about the chapters in the file,
// such as chapter titles, timecodes, and other metadata. This information
// is typically used to provide navigation within the file, allowing users
// to jump to specific sections or chapters.
//
// This method parses the chapter information and stores it for later use, enabling chapter-based navigation.
//
// Parameters:
//   - size: The size of the Chapters element in bytes.
//
// Returns:
//   - error: An error if the Chapters element could not be parsed.
func (mp *MatroskaParser) parseChapters(size uint64) error {
	data, err := mp.reader.readMetadata(size)
	if err != nil {
		return err
	}

	reader := bytes.NewReader(data)
	childReader := NewEBMLReader(&seekableReader{reader})

	for childReader.pos < int64(size) {
		element, errReadElement := childReader.ReadElement()
		if errReadElement != nil {
			if errors.Is(errReadElement, io.EOF) {
				break
			}
			return errReadElement
		}

		if element.ID == IDEditionEntry {
			chapters, errParseEditionEntry := mp.parseEditionEntry(element.Data)
			if errParseEditionEntry != nil {
				return errParseEditionEntry
			}
			var fallbackEnd uint64
			if mp.fileInfo != nil {
				fallbackEnd = mp.fileInfo.Duration
			}
			normalizeChapterTree(chapters, fallbackEnd)
			mp.chapters = append(mp.chapters, chapters...)
		}
	}

	return nil
}

func normalizeChapterTree(chapters []*Chapter, fallbackEnd uint64) {
	if len(chapters) == 0 {
		return
	}
	sort.SliceStable(chapters, func(i, j int) bool {
		return chapters[i].Start < chapters[j].Start
	})
	for i, ch := range chapters {
		if ch == nil {
			continue
		}
		var inferredEnd uint64
		if i+1 < len(chapters) && chapters[i+1] != nil && chapters[i+1].Start > ch.Start {
			inferredEnd = chapters[i+1].Start
		} else if fallbackEnd > ch.Start {
			inferredEnd = fallbackEnd
		}
		if ch.End == 0 || ch.End < ch.Start {
			if inferredEnd > ch.Start {
				ch.End = inferredEnd
			} else if ch.End < ch.Start {
				ch.End = ch.Start
			}
		}
		if len(ch.Children) > 0 {
			childFallback := ch.End
			if childFallback == 0 {
				childFallback = inferredEnd
			}
			normalizeChapterTree(ch.Children, childFallback)
		}
	}
}

func (mp *MatroskaParser) parseEditionEntry(data []byte) ([]*Chapter, error) {
	reader := bytes.NewReader(data)
	childReader := &EBMLReader{r: &seekableReader{reader}, pos: 0}

	var chapters []*Chapter
	for childReader.pos < int64(len(data)) {
		element, err := childReader.ReadElement()
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}

		if element.ID == IDChapterAtom {
			chapter, errParseChapterAtom := mp.parseChapterAtom(element.Data)
			if errParseChapterAtom != nil {
				return nil, errParseChapterAtom
			}
			chapters = append(chapters, chapter)
		}
	}
	return chapters, nil
}

func (mp *MatroskaParser) parseChapterAtom(data []byte) (*Chapter, error) {
	reader := bytes.NewReader(data)
	childReader := &EBMLReader{r: &seekableReader{reader}, pos: 0}

	chapter := &Chapter{
		Enabled: true, // Default value
	}

	for childReader.pos < int64(len(data)) {
		element, err := childReader.ReadElement()
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}

		switch element.ID {
		case IDChapterUID:
			chapter.UID = element.ReadUInt()
		case IDChapterTimeStart:
			chapter.Start = element.ReadUInt()
		case IDChapterTimeEnd:
			chapter.End = element.ReadUInt()
		case IDChapterHidden:
			chapter.Hidden = element.ReadUInt() != 0
		case IDChapterEnabled:
			chapter.Enabled = element.ReadUInt() != 0
		case IDChapterDisplay:
			display, errParseChapterDisplay := mp.parseChapterDisplay(element.Data)
			if errParseChapterDisplay != nil {
				return nil, errParseChapterDisplay
			}
			chapter.Display = append(chapter.Display, display)
		case IDChapterAtom:
			childChapter, errParseChapterAtom := mp.parseChapterAtom(element.Data)
			if errParseChapterAtom != nil {
				return nil, errParseChapterAtom
			}
			chapter.Children = append(chapter.Children, childChapter)
		}
	}

	return chapter, nil
}

func (mp *MatroskaParser) parseChapterDisplay(data []byte) (ChapterDisplay, error) {
	reader := bytes.NewReader(data)
	childReader := &EBMLReader{r: &seekableReader{reader}, pos: 0}

	display := ChapterDisplay{
		Language: "eng", // Default value
	}

	for childReader.pos < int64(len(data)) {
		element, err := childReader.ReadElement()
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return display, err
		}

		switch element.ID {
		case IDChapterString:
			display.String = element.ReadString()
		case IDChapterLanguage:
			display.Language = element.ReadString()
		case IDChapterCountry:
			display.Country = element.ReadString()
		}
	}
	return display, nil
}
