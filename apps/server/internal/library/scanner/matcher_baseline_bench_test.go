package scanner

import (
	"fmt"
	"testing"

	"github.com/rs/zerolog"

	"kamehouse/internal/database/models/dto"
)

// Costo de BayesianResolve por archivo según el tamaño del catálogo (OP-03). Con Database en nil
// el matcher no toca las asociaciones fantasma, así que la medición no depende de la base.
func BenchmarkBayesianResolveBaseline(b *testing.B) {
	nop := zerolog.Nop()
	for _, n := range []int{30, 300} {
		b.Run(fmt.Sprintf("catalogo_%d", n), func(b *testing.B) {
			catalog := make([]*dto.NormalizedMedia, 0, n)
			for i := range n {
				catalog = append(catalog, &dto.NormalizedMedia{
					ID:    i + 1,
					Title: &dto.NormalizedMediaTitle{Romaji: ptrStr(fmt.Sprintf("Serie de relleno %d", i))},
				})
			}
			m := &Matcher{MediaContainer: &MediaContainer{NormalizedMedia: catalog}, Logger: &nop}

			// Archivo construido igual que en el escaneo (NewLocalFileS). Su construcción queda fuera
			// del cronómetro: solo se mide BayesianResolve.
			const filePath = `E:\Anime\Mob Psycho 100 III\Mob Psycho 100 III - 05 [1080p].mkv`
			libraryRoots := []string{`E:\Anime`}
			b.ReportAllocs()
			for range b.N {
				b.StopTimer()
				lf := dto.NewLocalFileS(filePath, libraryRoots)
				b.StartTimer()
				m.BayesianResolve(lf)
			}
		})
	}
}
