package skipdetect

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
)

// crossChunkLen es la ventana (en segundos) que se huella al inicio y al final de
// cada episodio para el matching cross-episodio. Para archivos cortos se acota a
// la mitad de la duración.
const crossChunkLen = 300.0

func chunkLenFor(duration float64) float64 {
	if duration < 600.0 {
		return duration / 2.0
	}
	return crossChunkLen
}

type epFingerprint struct {
	introFP  []int
	outroFP  []int
	duration float64
}

// crossEpisodeScan (Método B) detecta OP/ED comparando la huella de audio de cada
// episodio contra la de sus vecinos: la intro y el outro son el único tramo que se
// repite casi idéntico entre episodios. Solo procesa los episodios en `need` más
// los vecinos que necesita para compararlos. Requiere ≥2 episodios huellados.
func (d *Detector) crossEpisodeScan(ctx context.Context, fpcalcBin string, mediaID int, episodes []episodeFile, need map[int]bool) map[int]detResult {
	byNum := make(map[int]episodeFile, len(episodes))
	for _, ep := range episodes {
		byNum[ep.EpisodeNumber] = ep
	}

	// Conjunto a huellar: cada episodio en `need` y sus vecinos de la misma saga
	// (ep-2, ep-1, ep+1, ep+2), que son los que se comparan entre sí.
	toFingerprint := make(map[int]bool)
	for epNum := range need {
		curEp, hasCur := byNum[epNum]
		if !hasCur {
			continue
		}
		toFingerprint[epNum] = true
		for _, n := range neighborsOf(epNum) {
			if nbEp, ok := byNum[n]; ok && sameSaga(curEp, nbEp) {
				toFingerprint[n] = true
			}
		}
	}

	toFingerprintSlice := make([]int, 0, len(toFingerprint))
	for epNum := range toFingerprint {
		toFingerprintSlice = append(toFingerprintSlice, epNum)
	}
	sort.Ints(toFingerprintSlice)

	fps := make(map[int]*epFingerprint)
	d.fingerprintEpisodeSet(ctx, fpcalcBin, mediaID, byNum, toFingerprintSlice, fps)
	if ctx.Err() != nil {
		return nil
	}

	// Si algún episodio en `need` quedó con 0 matches de OP o ED contra vecinos de la misma
	// saga (p. ej. episodio de frontera que aún usa el ED/OP de la saga anterior, como GT E041),
	// huellamos perezosamente sus vecinos ±1/±2 del otro lado de la frontera de saga.
	extraSet := make(map[int]bool)
	for epNum := range need {
		curEp, hasCur := byNum[epNum]
		if !hasCur {
			continue
		}
		if _, hasCurFP := fps[epNum]; !hasCurFP {
			continue
		}
		var crossCandidates []int
		for _, n := range neighborsOf(epNum) {
			nbEp, ok := byNum[n]
			if !ok || sameSaga(curEp, nbEp) {
				continue
			}
			if _, already := fps[n]; !already {
				crossCandidates = append(crossCandidates, n)
			}
		}
		if len(crossCandidates) == 0 {
			continue
		}
		sameOp, sameEd := matchEpisodeAgainstNeighbors(epNum, curEp, byNum, fps, true)
		if len(sameOp.starts) > 0 && len(sameEd.starts) > 0 {
			continue
		}
		for _, n := range crossCandidates {
			extraSet[n] = true
		}
	}
	if len(extraSet) > 0 {
		extraSlice := make([]int, 0, len(extraSet))
		for epNum := range extraSet {
			extraSlice = append(extraSlice, epNum)
		}
		sort.Ints(extraSlice)
		d.fingerprintEpisodeSet(ctx, fpcalcBin, mediaID, byNum, extraSlice, fps)
		if ctx.Err() != nil {
			return nil
		}
	}

	if len(fps) < 2 {
		return nil
	}

	results := make(map[int]detResult)
	for epNum := range need {
		r, ok := matchCrossEpisodeNeighbors(epNum, byNum, fps)
		if ok {
			results[epNum] = r
		}
	}
	return results
}

func (d *Detector) fingerprintEpisodeSet(ctx context.Context, fpcalcBin string, mediaID int, byNum map[int]episodeFile, epNums []int, fps map[int]*epFingerprint) {
	if len(epNums) == 0 {
		return
	}
	var fpsMu sync.Mutex
	total := len(epNums)
	var doneCount atomic.Int32

	numWorkers := 1 // Global resource coordinator also serializes concurrent scans.
	if len(epNums) < numWorkers {
		numWorkers = len(epNums)
	}

	epChan := make(chan int, len(epNums))
	for _, epNum := range epNums {
		epChan <- epNum
	}
	close(epChan)

	var wg sync.WaitGroup
	for i := 0; i < numWorkers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for epNum := range epChan {
				select {
				case <-ctx.Done():
					return
				default:
				}

				ep := byNum[epNum]
				chunk := chunkLenFor(ep.Duration)
				// Vía ffmpeg con track explícito: este método compara episodios ENTRE SÍ,
				// así que si la autoselección de ffmpeg eligiera un track distinto en cada
				// uno, se compararían idiomas distintos y no habría subsecuencia común.
				introFP, _, err := FingerprintRangeCached(ctx, d.cacheDir, fpcalcBin, d.ffmpegPath, ep.Path, ep.inputPath(), 0, chunk, ep.AudioIdx)
				if err != nil {
					d.logger.Warn().Err(err).Str("path", ep.Path).Msg("skipdetect: fallo al huellar intro")
					continue
				}
				outroFP, _, err := FingerprintRangeCached(ctx, d.cacheDir, fpcalcBin, d.ffmpegPath, ep.Path, ep.inputPath(), ep.Duration-chunk, chunk, ep.AudioIdx)
				if err != nil {
					d.logger.Warn().Err(err).Str("path", ep.Path).Msg("skipdetect: fallo al huellar outro")
					continue
				}

				currentDone := doneCount.Add(1)
				d.emit(mediaID, "fingerprinting", fmt.Sprintf("Generando huella de audio (episodio %d)...", ep.EpisodeNumber), int(float64(currentDone)/float64(total)*100))

				fpsMu.Lock()
				fps[epNum] = &epFingerprint{introFP: introFP, outroFP: outroFP, duration: ep.Duration}
				fpsMu.Unlock()
			}
		}()
	}
	wg.Wait()
}

type crossMatchAcc struct {
	starts    []float64
	ends      []float64
	neighbors int
}

const crossNeighborDurToleranceSec = 20.0

func similarNeighborDuration(a, b float64) bool {
	if a <= 0 || b <= 0 {
		return true
	}
	return math.Abs(a-b) <= crossNeighborDurToleranceSec
}

// matchEpisodeAgainstNeighbors compara cur contra los vecinos ±1/±2 que cumplan
// wantSameSaga (true = misma saga, false = frontera de saga adyacente). Prefiere
// vecinos con duración similar (|nb.duration - cur.duration| <= 20s) para evitar que
// episodios cortos trunquen el ED de episodios completos (p. ej. DBZ E008 vs E007/E009),
// cayendo a vecinos de distinta duración solo cuando ningún vecino de duración similar
// produjo coincidencia.
func matchEpisodeAgainstNeighbors(epNum int, curEp episodeFile, byNum map[int]episodeFile, fps map[int]*epFingerprint, wantSameSaga bool) (intro, outro crossMatchAcc) {
	cur, ok := fps[epNum]
	if !ok {
		return intro, outro
	}
	curDur := cur.duration
	if curDur <= 0 {
		curDur = curEp.Duration
	}

	compareWith := func(nb *epFingerprint, wantIntro, wantOutro bool, introAcc, outroAcc *crossMatchAcc) {
		if wantIntro {
			if mw := CompareFingerprints(cur.introFP, nb.introFP); mw.OK && ValidOpWindow(mw.Start1, mw.End1) {
				introAcc.starts = append(introAcc.starts, mw.Start1)
				introAcc.ends = append(introAcc.ends, mw.End1)
				introAcc.neighbors++
			}
		}
		if wantOutro {
			if mw := CompareFingerprints(cur.outroFP, nb.outroFP); mw.OK {
				chunk := chunkLenFor(cur.duration)
				absStart := (cur.duration - chunk) + mw.Start1
				absEnd := (cur.duration - chunk) + mw.End1
				if absEnd > cur.duration && absEnd <= cur.duration+15.0 {
					absEnd = cur.duration
				}
				if ValidEdWindow(absStart, absEnd, cur.duration) {
					outroAcc.starts = append(outroAcc.starts, absStart)
					outroAcc.ends = append(outroAcc.ends, absEnd)
					outroAcc.neighbors++
				}
			}
		}
	}

	var diffNeighbors []*epFingerprint
	for _, n := range neighborsOf(epNum) {
		nbEp, hasNbEp := byNum[n]
		if !hasNbEp || sameSaga(curEp, nbEp) != wantSameSaga {
			continue
		}
		nb, found := fps[n]
		if !found {
			continue
		}
		nbDur := nb.duration
		if nbDur <= 0 {
			nbDur = nbEp.Duration
		}
		if similarNeighborDuration(curDur, nbDur) {
			compareWith(nb, true, true, &intro, &outro)
		} else {
			diffNeighbors = append(diffNeighbors, nb)
		}
	}

	needIntroFb := len(intro.starts) == 0
	needOutroFb := len(outro.starts) == 0
	if (needIntroFb || needOutroFb) && len(diffNeighbors) > 0 {
		var fbIntro, fbOutro crossMatchAcc
		for _, nb := range diffNeighbors {
			compareWith(nb, needIntroFb, needOutroFb, &fbIntro, &fbOutro)
		}
		if needIntroFb {
			intro = fbIntro
		}
		if needOutroFb {
			outro = fbOutro
		}
	}

	return intro, outro
}

// matchCrossEpisodeNeighbors combina primero los vecinos de la misma saga y, si
// OP o ED arrojan 0 coincidencias, hace fallback a los vecinos ±1/±2 cruzando la
// frontera de saga (p. ej. inicio de saga que conserva el theme de la anterior).
func matchCrossEpisodeNeighbors(epNum int, byNum map[int]episodeFile, fps map[int]*epFingerprint) (detResult, bool) {
	curEp, hasCurEp := byNum[epNum]
	if !hasCurEp {
		return detResult{}, false
	}
	if _, hasFP := fps[epNum]; !hasFP {
		return detResult{}, false
	}

	intro, outro := matchEpisodeAgainstNeighbors(epNum, curEp, byNum, fps, true)
	if len(intro.starts) == 0 || len(outro.starts) == 0 {
		fbIntro, fbOutro := matchEpisodeAgainstNeighbors(epNum, curEp, byNum, fps, false)
		if len(intro.starts) == 0 && len(fbIntro.starts) > 0 {
			intro = fbIntro
		}
		if len(outro.starts) == 0 && len(fbOutro.starts) > 0 {
			outro = fbOutro
		}
	}

	var r detResult
	if len(intro.starts) > 0 {
		r.OpStart = median(intro.starts)
		r.OpEnd = median(intro.ends)
		r.Confidence = confidenceFor(intro.neighbors)
		r.Source = "fpcross"
	}
	if len(outro.starts) > 0 {
		r.EdOffset = median(outro.starts)
		r.EdEnd = median(outro.ends)
		if r.Source == "" {
			r.Confidence = confidenceFor(outro.neighbors)
			r.Source = "fpcross"
		}
	}
	if r.OpEnd > 0 || r.EdOffset > 0 {
		return r, true
	}
	return detResult{}, false
}

func neighborsOf(epNum int) []int {
	return []int{epNum - 2, epNum - 1, epNum + 1, epNum + 2}
}

func sameSaga(a, b episodeFile) bool {
	ka := strings.TrimSpace(a.SagaKey)
	kb := strings.TrimSpace(b.SagaKey)
	if ka == "" || kb == "" {
		return true
	}
	return ka == kb
}

func confidenceFor(neighbors int) float64 {
	c := 0.5 + float64(neighbors)*0.15
	if c > 1.0 {
		c = 1.0
	}
	return c
}

// median devuelve la mediana de una copia ordenada de xs (no muta el input).
func median(xs []float64) float64 {
	cp := append([]float64(nil), xs...)
	sort.Float64s(cp)
	return cp[len(cp)/2]
}
