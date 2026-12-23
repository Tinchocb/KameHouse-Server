package scanner

import "testing"

// Pares típicos de nombre de archivo contra título del catálogo. Línea base para medir el
// matching difuso (OP-02, OP-09) antes de cambiarlo.
var fuzzyBaselinePairs = [][2]string{
	{"Dragon Ball Super - 01 [1080p]", "Dragon Ball Super"},
	{"Shingeki no Kyojin Final Season 3", "Attack on Titan: The Final Season Part 3"},
	{"Mob Psycho 100 III", "Mob Psycho 100 S3"},
	{"Kimetsu no Yaiba Mugen Train", "Demon Slayer: Mugen Train"},
	{"One Piece 1000", "One Piece"},
}

func BenchmarkFuzzyMatchScoreBaseline(b *testing.B) {
	b.ReportAllocs()
	for i := range b.N {
		p := fuzzyBaselinePairs[i%len(fuzzyBaselinePairs)]
		_ = FuzzyMatchScore(p[0], p[1])
	}
}

func BenchmarkJaroWinklerBaseline(b *testing.B) {
	b.ReportAllocs()
	for i := range b.N {
		p := fuzzyBaselinePairs[i%len(fuzzyBaselinePairs)]
		_ = JaroWinklerSimilarity(p[0], p[1])
	}
}
