package matroska

import (
	"bytes"
	"testing"
)

func buildChapterAtom(uid, start, end uint64, title string, children ...[]byte) []byte {
	atom := new(bytes.Buffer)
	// ChapterUID (0x73C4)
	atom.Write([]byte{0x73, 0xC4, 0x81, byte(uid)})
	// ChapterTimeStart (0x91) - 8-byte uint for simplicity
	atom.Write([]byte{0x91, 0x88})
	for shift := 56; shift >= 0; shift -= 8 {
		atom.WriteByte(byte(start >> uint(shift)))
	}
	if end > 0 {
		atom.Write([]byte{0x92, 0x88})
		for shift := 56; shift >= 0; shift -= 8 {
			atom.WriteByte(byte(end >> uint(shift)))
		}
	}
	// ChapterDisplay (0x80)
	disp := new(bytes.Buffer)
	disp.Write([]byte{0x85})
	disp.Write(vintEncode(uint64(len(title))))
	disp.WriteString(title)
	atom.Write([]byte{0x80})
	atom.Write(vintEncode(uint64(disp.Len())))
	atom.Write(disp.Bytes())

	for _, child := range children {
		atom.Write([]byte{0xB6})
		atom.Write(vintEncode(uint64(len(child))))
		atom.Write(child)
	}
	return atom.Bytes()
}

func TestParseChapters_UnorderedMissingEndAndNested(t *testing.T) {
	child2 := buildChapterAtom(12, 100_000_000_000, 0, "Sub 2")
	child1 := buildChapterAtom(11, 90_000_000_000, 0, "Sub 1")

	atom2 := buildChapterAtom(2, 90_000_000_000, 0, "OP", child2, child1)
	atom1 := buildChapterAtom(1, 0, 0, "Cold Open")
	atom3 := buildChapterAtom(3, 180_000_000_000, 0, "Main")

	edition := new(bytes.Buffer)
	// Write atoms out of chronological order: atom3, atom1, atom2
	for _, a := range [][]byte{atom3, atom1, atom2} {
		edition.Write([]byte{0xB6})
		edition.Write(vintEncode(uint64(len(a))))
		edition.Write(a)
	}

	chaptersBuf := new(bytes.Buffer)
	chaptersBuf.Write([]byte{0x45, 0xB9})
	chaptersBuf.Write(vintEncode(uint64(edition.Len())))
	chaptersBuf.Write(edition.Bytes())

	mp := &MatroskaParser{
		fileInfo: &SegmentInfo{Duration: 1440_000_000_000},
	}
	normalizeChapters, err := mp.parseEditionEntry(edition.Bytes())
	if err != nil {
		t.Fatalf("parseEditionEntry: %v", err)
	}
	normalizeChapterTree(normalizeChapters, mp.fileInfo.Duration)

	if len(normalizeChapters) != 3 {
		t.Fatalf("chapters = %d, want 3", len(normalizeChapters))
	}
	if normalizeChapters[0].Display[0].String != "Cold Open" || normalizeChapters[0].End != 90_000_000_000 {
		t.Errorf("ch0 = %+v, want Cold Open end 90s", normalizeChapters[0])
	}
	if normalizeChapters[1].Display[0].String != "OP" || normalizeChapters[1].End != 180_000_000_000 {
		t.Errorf("ch1 = %+v, want OP end 180s", normalizeChapters[1])
	}
	if normalizeChapters[2].Display[0].String != "Main" || normalizeChapters[2].End != 1440_000_000_000 {
		t.Errorf("ch2 = %+v, want Main end 1440s", normalizeChapters[2])
	}
	children := normalizeChapters[1].Children
	if len(children) != 2 || children[0].Display[0].String != "Sub 1" || children[0].End != 100_000_000_000 || children[1].End != 180_000_000_000 {
		t.Errorf("nested children = %+v", children)
	}
}
