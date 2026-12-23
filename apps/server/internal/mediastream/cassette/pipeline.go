package cassette

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"kamehouse/internal/notifier"
	"kamehouse/internal/util"
	"kamehouse/internal/util/resourcebudget"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/rs/zerolog"
)

// PipelineKind distinguishes video from audio pipelines
type PipelineKind int

const (
	VideoKind PipelineKind = iota
	AudioKind
)

func (k PipelineKind) String() string {
	if k == VideoKind {
		return "video"
	}
	return "audio"
}

// LimitedBuffer keeps the last max bytes written to it in a thread-safe circular buffer.
type LimitedBuffer struct {
	mu  sync.Mutex
	buf []byte
	max int
}

// NewLimitedBuffer returns a LimitedBuffer keeping at most max bytes.
func NewLimitedBuffer(max int) *LimitedBuffer {
	return &LimitedBuffer{buf: make([]byte, 0, max), max: max}
}

func (b *LimitedBuffer) Write(p []byte) (n int, err error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	n = len(p)
	if len(p) >= b.max {
		// A single write larger than the buffer: keep only its tail.
		b.buf = append(b.buf[:0], p[len(p)-b.max:]...)
		return n, nil
	}
	if len(b.buf)+len(p) > b.max {
		overflow := (len(b.buf) + len(p)) - b.max
		if overflow < len(b.buf) {
			b.buf = b.buf[overflow:]
		} else {
			b.buf = b.buf[:0]
		}
	}
	b.buf = append(b.buf, p...)
	return n, nil
}

func (b *LimitedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return string(b.buf)
}

// head represents an ffmpeg process encoding segments
type head struct {
	start    int32              // First segment this head was launched for.
	segment  int32              // Current segment (updated as ffmpeg writes segments).
	end      int32              // First segment NOT included in this head's work.
	cmd      *exec.Cmd          // The ffmpeg process.
	cancel   context.CancelFunc // Cancels the head's soft-close goroutine.
	release  func()             // Governor slot release function.
	released *sync.Once         // Ensures release is called at most once (early kill or natural exit).
	// gen identifies the runHead call that owns this slot. readSegments, reapProcess
	// and runHead's failure path only touch the slot while it is still theirs.
	gen uint64
	// dying: killed but its owner has not finished yet (ffmpeg still exiting, or
	// runHead still starting). The slot must not be reused meanwhile: the output
	// path is outPathFmt(encoderID), so two ffmpeg would write the same files.
	dying bool
}

const seekThreshold int32 = 5

var deletedHead = head{start: -1, segment: -1, end: -1}

// ErrSegmentOutOfRange is returned when a requested segment index lies beyond the
// pipeline's current segment table. Callers should map it to HTTP 404 (not 500):
// clients legitimately probe segments near/past EOF.
var ErrSegmentOutOfRange = errors.New("cassette: segment index out of range")

// Pipeline manages a single encode stream
type Pipeline struct {
	kind     PipelineKind
	label    string // e.g. "video (720p)" or "audio 0"
	session  *Session
	segments *SegmentTable
	velocity *VelocityEstimator

	// heads tracks all in-flight encoder processes.
	headsMu       sync.RWMutex
	heads         []head
	nextHeadGen   uint64 // guarded by headsMu
	activeHeadsWg sync.WaitGroup

	// killCh is recreated each time a segment is requested. Closing it
	// aborts any WaitFor in progress.
	killCh chan struct{}

	settings *Settings
	governor *Governor
	logger   *zerolog.Logger

	ctx    context.Context
	cancel context.CancelFunc

	// buildArgs is the strategy function that produces the quality-specific
	// part of the ffmpeg command line.
	buildArgs func(segmentTimes string, hw *HwAccelProfile) []string

	// outPathFmt returns the output path pattern for a given encoder ID.
	outPathFmt func(encoderID int) string
}

// PipelineConfig configures a new pipeline
type PipelineConfig struct {
	Kind       PipelineKind
	Label      string
	Session    *Session
	Settings   *Settings
	Governor   *Governor
	Logger     *zerolog.Logger
	BuildArgs  func(segmentTimes string, hw *HwAccelProfile) []string
	OutPathFmt func(encoderID int) string
}

// NewPipeline creates a pipeline and initializes its segment table
func NewPipeline(cfg PipelineConfig) *Pipeline {
	ctx, cancel := context.WithCancel(context.Background())

	length, isDone := cfg.Session.Keyframes.Length()
	segments := NewSegmentTable(length)

	p := &Pipeline{
		kind:       cfg.Kind,
		label:      cfg.Label,
		session:    cfg.Session,
		segments:   segments,
		velocity:   NewVelocityEstimator(30 * time.Second),
		heads:      make([]head, 0, 4),
		killCh:     make(chan struct{}),
		settings:   cfg.Settings,
		governor:   cfg.Governor,
		logger:     cfg.Logger,
		ctx:        ctx,
		cancel:     cancel,
		buildArgs:  cfg.BuildArgs,
		outPathFmt: cfg.OutPathFmt,
	}

	if !isDone {
		cfg.Session.Keyframes.AddListener(func(length int) {
			segments.Grow(length)
		})
		// Catch up on any batch appended between Length() and AddListener
		// (Grow is monotonic, so this is a no-op otherwise).
		n, _ := cfg.Session.Keyframes.Length()
		segments.Grow(int(n))
	}

	// Scan for existing segments on disk (segment reuse).
	go p.reclaimExistingSegments()

	return p
}

// reclaimExistingSegments scans for matches on disk
func (p *Pipeline) reclaimExistingSegments() {
	dir := filepath.Dir(p.outPathFmt(0))
	entries, err := os.ReadDir(dir)
	if err != nil {
		return // Not an error — dir may not exist yet.
	}

	found := make(map[int]map[int32]bool)

	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		// Session filenames end in -<encoderID>-<segment>.ts. Validate the
		// reconstructed filename against this pipeline to exclude other tracks.
		stem := strings.TrimSuffix(entry.Name(), ".ts")
		last := strings.LastIndexByte(stem, '-')
		if last < 0 {
			continue
		}
		seg64, err := strconv.ParseInt(stem[last+1:], 10, 32)
		prefix := stem[:last]
		previous := strings.LastIndexByte(prefix, '-')
		if err != nil || previous < 0 {
			continue
		}
		eid, err := strconv.Atoi(prefix[previous+1:])
		seg := int32(seg64)
		if err != nil || eid < 0 || fmt.Sprintf(filepath.Base(p.outPathFmt(eid)), seg) != entry.Name() {
			continue
		}
		if seg < 0 || seg >= int32(p.segments.Len()) {
			continue
		}
		if found[eid] == nil {
			found[eid] = make(map[int32]bool)
		}
		found[eid][seg] = true
	}

	// A file on disk counts as a finished segment only when the next one exists: ffmpeg opens
	// segment N+1 after closing N. The newest file of each run of consecutive segments may be
	// the one a killed ffmpeg was writing (or one a head launched meanwhile is writing right
	// now, since this scan runs concurrently with the first runHead); marking it ready would
	// serve a truncated segment.
	reclaimed := 0
	for eid, segments := range found {
		for seg := range segments {
			// The successor must belong to the same encoder. A segment from a
			// different encoder cannot prove this file was closed completely.
			if segments[seg+1] && !p.segments.IsReady(seg) {
				p.segments.MarkReady(seg, eid)
				reclaimed++
			}
		}
	}

	if reclaimed > 0 {
		p.logger.Debug().
			Int("count", reclaimed).
			Str("pipeline", p.label).
			Msg("cassette: reclaimed existing segments from disk")
	}
}

// GetIndex generates an hls variant playlist for this pipeline's segments
func (p *Pipeline) GetIndex(token string) (string, error) {
	return GenerateVariantPlaylist(
		p.session.Keyframes,
		float64(p.session.Info.Duration),
		p.session.linkQuery(token),
	), nil
}

// GetSegment blocks until the requested segment is ready and returns the path
// to the .ts file on disk
func (p *Pipeline) GetSegment(ctx context.Context, seg int32) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if seg < 0 || seg >= int32(p.segments.Len()) {
		return "", fmt.Errorf("%w: index %d (len=%d)", ErrSegmentOutOfRange, seg, p.segments.Len())
	}

	// Record for velocity tracking
	p.velocity.Record(seg)

	// If a seek is detected, kill stale heads across ALL pipelines in this session
	// to free governor slots and ensure both video and audio restart fresh from
	// the seek target — while keeping heads already launched for this seek region
	// alive so the sibling track (e.g. audio arriving right after video on the same
	// seek) does not kill the brand-new head and force a double respawn.
	// killHeadLocked releases governor slots immediately (via sync.Once on each head),
	// so the subsequent governor.Acquire() in runHead does not block waiting for
	// cmd.Wait() to return (which can take 100-500ms on Windows after Process.Kill).
	if p.velocity.DetectSeek(seekThreshold) {
		p.session.KillStalePipelineHeads(seg)
		p.velocity.Reset()
		p.velocity.Record(seg)
	}

	// A kill-triggered abort is not an encode failure, so it must not consume one
	// of the three attempts: a burst of seeks (each one calling
	// KillAllPipelineHeads) can otherwise tear down this pipeline's heads three
	// times in microseconds and fail the request. Aborts get their own, looser
	// budget; the request context still bounds the total wait.
	const maxAborts = 10
	aborts := 0

	for attempt := 0; attempt < 3; {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		p.headsMu.Lock()
		select {
		case <-p.killCh:
			p.killCh = make(chan struct{})
		default:
		}
		killCh := p.killCh
		p.headsMu.Unlock()

		if p.segments.IsReady(seg) {
			p.prefetch(seg)
			return p.segmentPath(seg), nil
		}

		// decide whether to spawn a new encoder
		p.headsMu.RLock()
		distance := p.minHeadDistance(seg)
		scheduled := p.isScheduled(seg)
		p.headsMu.RUnlock()

		// Umbral de distancia dinámico basado en la velocidad de consumo (segmentos por segundo)
		// Al reproducir a velocidad 1x, v es aproximadamente 0.25 segs/s.
		// Si la velocidad aumenta, reducimos el umbral para ser más proactivos (mínimo de 15 segundos).
		threshold := 60.0
		if v := p.velocity.SegmentsPerSecond(); v > 0.25 {
			threshold = 60.0 / (v / 0.25)
			if threshold < 15.0 {
				threshold = 15.0
			}
		}

		if distance > threshold || !scheduled {
			if err := p.runHead(ctx, seg, false); err != nil {
				return "", err
			}
		}

		// Wait for the segment, allowing the client's request ctx to
		// abort the wait early if they disconnect
		waitStart := time.Now()
		waitCtx, waitCancel := context.WithTimeout(ctx, 30*time.Second)
		err := p.segments.WaitFor(waitCtx, seg, killCh)
		waitCancel()

		if err == nil {
			p.prefetch(seg)
			return p.segmentPath(seg), nil
		}

		if ctx.Err() != nil {
			// Producers belong to the shared pipeline, not to this HTTP request.
			// A canceled fragment must not abort other readers or a newer seek.
			// Session shutdown, seeks and the idle tracker own producer cleanup.
			return "", fmt.Errorf("cassette: %s segment %d not ready: %w", p.label, seg, err)
		}

		// Our heads were killed out from under us — by a seek in this pipeline or
		// in a sibling one. Respawn without burning an attempt, and without
		// killing the heads that the concurrent seek may have just started.
		if errors.Is(err, ErrWaitAborted) {
			aborts++
			if aborts > maxAborts {
				return "", fmt.Errorf("cassette: %s segment %d aborted %d times", p.label, seg, aborts)
			}
			continue
		}

		attempt++
		p.logger.Warn().Int("attempt", attempt).Int32("seg", seg).
			Str("session", p.session.hash).Str("pipeline", p.label).
			Str("kind", p.kind.String()).Dur("wait_ms", time.Since(waitStart)).
			Interface("heads", p.headDiagnostics()).Err(err).
			Msg("cassette: segment wait timed out, retrying...")

		if attempt >= 3 {
			// Último intento fallido: se libera todo antes de devolver el error.
			p.killAllHeads()
			continue
		}

		// Un timeout no significa que la cabeza esté colgada: si la que produce el segmento
		// sigue viva se la espera de nuevo, porque reiniciarla pierde todo lo ya codificado
		// (y con varias calidades en paralelo ese reinicio es lo que tumbaba el stream). Sólo
		// se matan las cabezas que no cubren el segmento, y únicamente si no hay ninguna que
		// lo cubra, para que runHead pueda respawnear.
		p.headsMu.RLock()
		scheduled = p.isScheduled(seg)
		p.headsMu.RUnlock()
		if !scheduled {
			p.killStaleHeads(seg)
		}
	}

	return "", fmt.Errorf("cassette: %s segment %d not ready after retries", p.label, seg)
}

// segmentPath returns the path for a ready segment
func (p *Pipeline) segmentPath(seg int32) string {
	return fmt.Sprintf(filepath.ToSlash(p.outPathFmt(p.segments.EncoderID(seg))), seg)
}

// Kill signals all ffmpeg heads to stop and closes the pipeline context, waiting
// for all processes to fully exit to ensure no files are locked
func (p *Pipeline) Kill() {
	p.cancel() // Cancel the global pipeline context
	p.headsMu.Lock()
	for i := range p.heads {
		p.killHeadLocked(i)
	}
	p.headsMu.Unlock()

	// block until all reaper goroutines have finished, ensuring no ffmpeg
	// process is still lingering and locking files
	p.activeHeadsWg.Wait()
}

// killHeadLocked terminates an encoder head
func (p *Pipeline) killHeadLocked(id int) {
	defer func() { _ = recover() }() // Guard against double-close of killCh.
	select {
	case <-p.killCh:
	default:
		close(p.killCh)
	}
	h := p.heads[id]
	if h.cancel != nil {
		h.cancel()
	}
	// Release the governor slot immediately — before waiting for the process to exit.
	// This lets the next runHead acquire a slot without blocking on cmd.Wait(),
	// which significantly reduces seek latency (especially on Windows).
	if h.released != nil && h.release != nil {
		h.released.Do(h.release)
	}
	if h.segment == -1 && h.end == -1 {
		return // free slot, or already dying
	}
	cmd := h.cmd
	p.heads[id].cmd = nil
	p.heads[id].start = -1
	p.heads[id].segment = -1
	p.heads[id].end = -1
	p.heads[id].dying = true // freed by its owner (reapProcess / runHead failure)

	// Use util.KillCmd to guarantee tree termination across platforms asynchronously
	// so taskkill on Windows doesn't block headsMu/videosMu during seek.
	if cmd != nil {
		go func(c *exec.Cmd) {
			_ = util.KillCmd(c)
		}(cmd)
	}
}

// claimHeadSlotLocked stores h in the first free slot (never a dying one) and
// returns its encoderID. Caller holds headsMu.
func (p *Pipeline) claimHeadSlotLocked(h head) int {
	for i, cur := range p.heads {
		if cur.segment == -1 && cur.end == -1 && !cur.dying {
			p.heads[i] = h
			return i
		}
	}
	p.heads = append(p.heads, h)
	return len(p.heads) - 1
}

// killAllHeads kills all active heads in the pipeline
func (p *Pipeline) killAllHeads() {
	p.headsMu.Lock()
	defer p.headsMu.Unlock()
	for i, h := range p.heads {
		if h.segment == -1 {
			continue
		}
		if p.logger != nil {
			p.logger.Trace().Int("eid", i).Str("pipeline", p.label).Int32("at", h.segment).
				Msg("cassette: killing active head to free resources")
		}
		p.killHeadLocked(i)
	}
}

// headCoversSeek reports whether h is already serving a seek to seg: either it
// was launched for this seek region (start near seg, so it may already have
// raced ahead of seg on a fast transmux pipeline), or its current frontier sits
// right behind seg and covers it.
func headCoversSeek(h head, seg, tolerance int32) bool {
	if h.segment < 0 || seg >= h.end {
		return false
	}
	if util.Abs32(h.start-seg) <= tolerance {
		return true
	}
	return h.segment <= seg && seg-h.segment <= tolerance
}

// killHeadsOutsideSeek kills active heads in the pipeline that are not already
// serving a seek to seg.
func (p *Pipeline) killHeadsOutsideSeek(seg int32) {
	p.headsMu.Lock()
	defer p.headsMu.Unlock()
	for i, h := range p.heads {
		if h.segment == -1 {
			continue
		}
		if headCoversSeek(h, seg, seekThreshold) {
			continue
		}
		if p.logger != nil {
			p.logger.Trace().Int("eid", i).Str("pipeline", p.label).Int32("at", h.segment).
				Msg("cassette: killing active head to free resources")
		}
		p.killHeadLocked(i)
	}
}

// killStaleHeads mata las cabezas que no cubren seg, para liberar sus slots del governor
// antes de respawnear. La cabeza que cubre seg no se toca.
func (p *Pipeline) killStaleHeads(seg int32) {
	p.headsMu.Lock()
	defer p.headsMu.Unlock()
	for i, h := range p.heads {
		if h.segment == -1 {
			continue
		}
		if h.segment <= seg && seg < h.end {
			continue
		}
		p.killHeadLocked(i)
	}
}

// encoder head management

type headDiagnostic struct {
	Encoder int    `json:"encoder"`
	PID     int    `json:"pid"`
	Segment int32  `json:"segment"`
	End     int32  `json:"end_exclusive"`
	Gen     uint64 `json:"generation"`
	Dying   bool   `json:"dying"`
}

// Copy under the lock; logging never reads mutable heads or includes source URLs.
func (p *Pipeline) headDiagnostics() []headDiagnostic {
	p.headsMu.RLock()
	defer p.headsMu.RUnlock()
	result := make([]headDiagnostic, 0, len(p.heads))
	for id, h := range p.heads {
		if h.segment < 0 {
			continue
		}
		d := headDiagnostic{Encoder: id, Segment: h.segment, End: h.end, Gen: h.gen, Dying: h.dying}
		if h.cmd != nil && h.cmd.Process != nil {
			d.PID = h.cmd.Process.Pid
		}
		result = append(result, d)
	}
	return result
}

// isScheduled reports if any head covers seg
func (p *Pipeline) isScheduled(seg int32) bool {
	for _, h := range p.heads {
		if h.segment >= 0 && h.cmd != nil && h.segment <= seg && seg < h.end {
			return true
		}
	}
	return false
}

// headNearLocked reports whether a live head already covers start and sits at most one segment
// behind it. Unlike isScheduled and minHeadDistance it also counts heads that are still
// launching (cmd not set yet). Caller holds headsMu.
func (p *Pipeline) headNearLocked(start int32) bool {
	for _, h := range p.heads {
		if h.segment >= 0 && h.segment <= start && start < h.end && start-h.segment <= 1 {
			return true
		}
	}
	return false
}

// minHeadDistance returns distance to nearest head
func (p *Pipeline) minHeadDistance(seg int32) float64 {
	t := p.session.Keyframes.Get(seg)
	best := math.Inf(1)
	for _, h := range p.heads {
		if h.segment < 0 || h.cmd == nil || seg >= h.end {
			continue
		}
		ht := p.session.Keyframes.Get(h.segment)
		if ht > t {
			continue
		}
		if d := t - ht; d < best {
			best = d
		}
	}
	return best
}

// prefetch speculatively spawns an encoder by using VelocityEstimator
func (p *Pipeline) prefetch(current int32) {
	// Audio is cheap to encode on demand, skip prefetch
	if p.kind == AudioKind {
		return
	}

	lookAhead := p.velocity.LookAhead(5) // base 5 segments, scales up
	length := int32(p.segments.Len())

	p.headsMu.RLock()
	defer p.headsMu.RUnlock()

	for i := current + 1; i <= min(current+lookAhead, length-1); i++ {
		if p.segments.IsReady(i) {
			continue
		}
		if d := p.minHeadDistance(i); d < 60+5*float64(i-current) {
			continue
		}
		go func(s int32) { _ = p.runHead(p.ctx, s, true) }(i)
		return // only one speculative head per request
	}
}

// headProfileFor devuelve el perfil con el que arranca una cabeza de ffmpeg. El audio nunca
// usa el encoder de video: con el perfil GPU reservaba una sesión NVENC (cap 3, así dos
// cabezas de audio dejaban a los videos sin GPU) y, si su stderr coincidía con un patrón
// hw, apagaba la GPU de toda la sesión.
func headProfileFor(kind PipelineKind, active HwAccelProfile, preset string) HwAccelProfile {
	if kind == AudioKind {
		return FallbackToCPU(preset)
	}
	return active
}

// boolToReserve converts a bool to a reserve count for NVENC arbiter
func boolToReserve(speculative bool) int {
	if speculative {
		return 1
	}
	return 0
}

// computeHeadEnd calculates the exclusive upper segment bound for an encoder
// head starting at `start` given `length` extracted keyframes.
// When keyframe extraction is still in progress (`!isDone`), GenerateVariantPlaylist
// advertises segments [0, length-1), so cap at `length-1` rather than subtracting
// 2 (which left the last advertised segment unschedulable when length <= start+2).
func computeHeadEnd(start, length int32, isDone bool) int32 {
	end := min(start+100, length)
	if !isDone {
		end = min(end, length-1)
	}
	return end
}

// runHead launches an ffmpeg process from [start, end).
// it acquires a slot from the governor.
func (p *Pipeline) runHead(ctx context.Context, start int32, speculative bool) error {
	if ctx == nil {
		ctx = p.ctx
	}
	length, isDone := p.session.Keyframes.Length()
	end := computeHeadEnd(start, length, isDone)

	// shrink range to stop at the first already-ready segment.
	for i := start; i < end; i++ {
		if p.segments.IsReady(i) {
			end = i
			break
		}
	}
	if start >= end {
		return nil
	}

	// acquire a slot from the governor. A speculative head never waits for one: parked in the
	// FIFO channel queue it would be served before the head a player requests right after a seek
	// (killAllHeads frees slots first), and prefetch fires once per ready segment, so every
	// request would leave one more goroutine parked here for the same segment.
	var release func()
	if speculative {
		var ok bool
		if release, ok = p.governor.TryAcquire(); !ok {
			return nil
		}
	} else {
		var err error
		if release, err = p.governor.Acquire(ctx); err != nil {
			return fmt.Errorf("cassette: governor denied slot: %w", err)
		}
	}
	// guard against the select race: when both the semaphore and ctx.Done()
	// are immediately ready, Go picks randomly. If the semaphore won but the
	// context was already cancelled (e.g. pipeline was Kill()ed), bail now.
	if p.ctx.Err() != nil || ctx.Err() != nil {
		release()
		return fmt.Errorf("cassette: pipeline cancelled")
	}

	headCtx, headCancel := context.WithCancel(p.ctx)
	success := false
	encoderID := -1
	var gen uint64
	defer func() {
		if success {
			return
		}
		headCancel()
		// Free the reserved encoder slot on any failure path so it does not
		// linger as a phantom scheduled head (which would make isScheduled /
		// minHeadDistance treat this range as covered forever). The governor
		// slot itself is released by the explicit combinedRelease() calls on
		// those paths.
		if encoderID >= 0 {
			p.headsMu.Lock()
			if p.heads[encoderID].gen == gen {
				p.heads[encoderID] = deletedHead
			}
			p.headsMu.Unlock()
			p.activeHeadsWg.Done()
		}
	}()

	headProfile := headProfileFor(p.kind, p.settings.GetHwAccel(), p.settings.Preset)
	var nvencRelease func()
	if headProfile.Name == "nvidia" {
		var ok bool
		nvencRelease, ok = p.governor.TryAcquireNVENC(boolToReserve(speculative))
		if !ok {
			// fallback just this head to CPU
			p.logger.Debug().Int32("start", start).Msg("cassette/pipeline: NVENC saturated, head falling back to CPU")
			headProfile = FallbackToCPU(p.settings.Preset)
		}
	}

	combinedRelease := func() {
		if nvencRelease != nil {
			nvencRelease()
		}
		release()
	}
	// Create a sync.Once so the governor slot is released exactly once
	// by either killHeadLocked or reapProcess.
	once := &sync.Once{}

	// Claim the encoder slot with a non-free marker while holding the lock, so a
	// concurrent runHead (e.g. a speculative prefetch racing a real request) cannot
	// pick the same encoderID and spawn a second ffmpeg writing to the same output
	// path. cmd/stdin/release are filled in after cmd.Start(); cancel is set now so
	// a seek that kills this head during startup aborts headCtx and fails cmd.Start()
	// fast. release/released are intentionally left nil until the process exists, so
	// killHeadLocked does not release a governor slot the head hasn't taken ownership
	// of yet (the pre-Start failure paths release it via combinedRelease()).
	p.headsMu.Lock()
	// Checked under headsMu: Kill() cancels p.ctx before taking the lock, so either
	// we see the cancellation here or our wg.Add happens before Kill's Wait.
	if p.ctx.Err() != nil {
		p.headsMu.Unlock()
		combinedRelease()
		return fmt.Errorf("cassette: pipeline cancelled")
	}
	// Another prefetch (they fire once per ready segment) may have claimed this range, or even
	// finished its first segment, while this one was launching: a second ffmpeg would only
	// encode the same segments until readSegments tells it to quit.
	if speculative && (p.segments.IsReady(start) || p.headNearLocked(start)) {
		p.headsMu.Unlock()
		combinedRelease()
		return nil
	}
	p.nextHeadGen++
	gen = p.nextHeadGen
	encoderID = p.claimHeadSlotLocked(head{start: start, segment: start, end: end, cancel: headCancel, gen: gen})
	p.activeHeadsWg.Add(1) // Done in reapProcess, or in the failure defer above
	p.headsMu.Unlock()

	// build ffmpeg arguments
	startSeg := start
	startRef := float64(0)
	if start != 0 {
		startSeg = start - 1
		if p.kind == AudioKind {
			// El audio requiere posicionarse exactamente en la marca del keyframe anterior
			// para mantener la continuidad en la tubería y timestamps correctos.
			startRef = p.session.Keyframes.Get(startSeg)
		} else {
			// El video requiere un margen extra de 10ms para evitar que -noaccurate_seek
			// retroceda por error al keyframe anterior por problemas de redondeo float.
			startRef = p.session.Keyframes.Get(startSeg) + 0.01
		}
	}

	endPad := int32(1)
	if end == length {
		endPad = 0
	}

	// We must include the "start" keyframe as a boundary so ffmpeg spits out
	// the pre-segment (which we discard) as a separate file
	firstBoundary := start + 1
	if start != 0 {
		firstBoundary = start
	}

	segmentTimes := p.session.Keyframes.Slice(firstBoundary, end+endPad)
	if len(segmentTimes) == 0 {
		segmentTimes = []float64{9_999_999}
	}

	outPath := p.outPathFmt(encoderID)
	if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
		combinedRelease()
		return err
	}

	threads := resourcebudget.Current().Threads
	args := []string{"-nostats", "-hide_banner", "-loglevel", "warning",
		"-threads", strconv.Itoa(threads),
		"-filter_threads", strconv.Itoa(threads),
		// Limit input analysis so FFmpeg starts writing the first segment faster.
		// Default values (5 000 000 µs / 5 MB) force reading deep into large MKV
		// files before the muxer is ready. 10 MB is enough to detect all streams.
		"-analyzeduration", "10000000", "-probesize", "10000000",
	}
	isCopy := false
	if p.buildArgs != nil {
		for _, arg := range p.buildArgs("", &headProfile) {
			if arg == "copy" {
				isCopy = true
				break
			}
		}
	}
	// Only video pipelines benefit from hardware-accelerated decoding. Audio pipelines
	// re-encode audio only (-map 0:a with -sn -dn) and must NOT receive the video decode
	// flags (e.g. -hwaccel cuda -hwaccel_output_format cuda): they are useless for audio
	// and make the audio ffmpeg needlessly open a GPU decode context, competing for scarce
	// NVDEC/NVENC sessions with the concurrent video transcode.
	if !isCopy && p.kind == VideoKind {
		args = append(args, headProfile.DecodeFlags...)
	}

	if startRef != 0 {
		if p.kind == VideoKind && !isCopy {
			args = append(args, "-noaccurate_seek")
		}
		args = append(args, "-ss", fmt.Sprintf("%.6f", startRef))
	}

	if end+1 < length {
		endRef := p.session.Keyframes.Get(end + 1)
		// compensate for the offset between the requested -ss and the actual
		// keyframe that ffmpeg landed on
		endRef += startRef - p.session.Keyframes.Get(startSeg)
		args = append(args, "-to", fmt.Sprintf("%.6f", endRef))
	}

	args = append(args,
		"-sn", "-dn",
		"-i", p.session.Path,
		"-map_metadata", "-1", // ?
		"-map_chapters", "-1", // ?
		"-copyts",
		"-muxdelay", "0",
	)

	// -force_key_frames (encode path, inside buildArgs) is evaluated against the
	// output timeline, which -copyts keeps absolute, so it receives the absolute
	// keyframe times.
	segStr := toSegmentStr(segmentTimes)
	args = append(args, p.buildArgs(segStr, &headProfile)...)
	if headProfile.Name != "custom" {
		args = append(args, "-threads", strconv.Itoa(threads))
	}

	// The segment muxer's -segment_times, in contrast, are interpreted RELATIVE to
	// the -ss seek point when input seeking is combined with -copyts (observed on
	// ffmpeg 8.x). Passing absolute times makes the muxer never reach a split
	// boundary, so it emits the whole range as a single file and the requested
	// segment is never produced ("segment N not ready after retries") — which
	// freezes playback on every seek, audio-track switch, or resume-from-progress
	// into a non-initial position. Shift the split points by the seek reference so
	// they are relative; -copyts still keeps the segment *content* PTS absolute,
	// which is what the HLS playlist and hls.js expect.
	segmentTimesForMuxer := segmentTimes
	if startRef != 0 {
		segmentTimesForMuxer = make([]float64, len(segmentTimes))
		for i, t := range segmentTimes {
			segmentTimesForMuxer[i] = t - startRef
		}
	}
	segMuxStr := toSegmentStr(segmentTimesForMuxer)

	args = append(args,
		"-f", "segment",
		"-segment_time_delta", "0.05",
		"-segment_format", "mpegts",
		"-segment_times", segMuxStr,
		"-segment_list_type", "flat",
		"-segment_list", "pipe:1",
		"-segment_start_number", fmt.Sprint(startSeg),
		outPath,
	)

	p.logger.Trace().Str("pipeline", p.label).Int("eid", encoderID).
		Int32("start", start).Int32("end", end).
		Msgf("cassette: spawning ffmpeg")

	cmd := util.NewCmdCtx(headCtx, p.settings.FfmpegPath, args...)

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		combinedRelease()
		return err
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		_ = stdout.Close()
		combinedRelease()
		return err
	}
	stderr := NewLimitedBuffer(64 * 1024)
	cmd.Stderr = stderr

	if err := cmd.Start(); err != nil {
		_ = stdout.Close()
		_ = stdin.Close()
		combinedRelease()
		return err
	}

	p.headsMu.Lock()
	if p.heads[encoderID].dying {
		// Killed while starting: headCtx is already cancelled, so the listener
		// below makes ffmpeg quit; reapProcess frees the slot. Stay "dying".
		p.heads[encoderID].cmd = cmd
		p.heads[encoderID].release = combinedRelease
		p.heads[encoderID].released = once
	} else {
		p.heads[encoderID] = head{
			start: start, segment: start, end: end, cancel: headCancel,
			release: combinedRelease, released: once,
			cmd: cmd, gen: gen,
		}
	}
	p.headsMu.Unlock()

	// read segment list from stdout
	go p.readSegments(encoderID, gen, start, end, stdout, stdin)

	// cancel listener, propagates context cancellation to ffmpeg
	go func(ctx context.Context) {
		<-ctx.Done()
		_, _ = stdin.Write([]byte("q"))
		_ = stdin.Close()
	}(headCtx)

	// Goroutine: reap process and release governor slot.
	// reapProcess uses once.Do(combinedRelease) so the slot is freed exactly once,
	// even if killHeadLocked already released it early.
	go p.reapProcess(headCtx, encoderID, gen, cmd, stderr, once, combinedRelease, headCancel, headProfile)

	success = true
	return nil
}

// readSegments processes the segment list from stdout.
// As each segment is ready, it marks it as ready in the segments map.
func (p *Pipeline) readSegments(
	encoderID int,
	gen uint64,
	start, end int32,
	stdout io.ReadCloser,
	stdin io.WriteCloser,
) {
	scanner := bufio.NewScanner(stdout)
	format := filepath.Base(p.outPathFmt(encoderID))

	for scanner.Scan() {
		var seg int32
		if _, err := fmt.Sscanf(scanner.Text(), format, &seg); err != nil {
			continue
		}
		if seg < start {
			continue // pre-segment produced by -ss padding, discard
		}

		p.headsMu.Lock()
		if h := &p.heads[encoderID]; h.gen == gen && !h.dying {
			h.segment = seg
		}
		p.headsMu.Unlock()

		drainAndQuit := func() {
			go func() {
				defer func() {
					_ = recover()
				}()
				_, _ = stdin.Write([]byte("q\n"))
				_ = stdin.Close()
				_, _ = io.Copy(io.Discard, stdout)
				_ = stdout.Close()
			}()
		}

		if p.segments.IsReady(seg) {
			// another encoder beat us, quit to avoid duplicate work.
			// write q and drain stdout in a goroutine so readSegments never blocks on a full pipe.
			drainAndQuit()
			return
		}

		p.segments.MarkReady(seg, encoderID)

		if seg == end-1 {
			drainAndQuit()
			return // range complete, ffmpeg will finish naturally
		}
		if p.segments.IsReady(seg + 1) {
			// next segment already done by another head, no point continuing.
			// write q and drain stdout in a goroutine so readSegments never blocks on a full pipe.
			drainAndQuit()
			return
		}
	}

	// cmd.Wait (reapProcess) also closes the pipe; closing it here makes the
	// ownership explicit and is a no-op if Wait got there first.
	_ = stdout.Close()

	// os.ErrClosed is expected when reapProcess' cmd.Wait closes the pipe
	// under us after ffmpeg is killed; don't report it as an error.
	if err := scanner.Err(); err != nil && !errors.Is(err, os.ErrClosed) {
		p.logger.Error().Err(err).Msg("cassette: scanner error during segment read")
	}
}

// reapProcess waits for the ffmpeg process to exit, marks its head as deleted,
// and releases the governor slot. If a hardware acceleration failure is
// detected, it logs actionable guidance.
func (p *Pipeline) reapProcess(ctx context.Context, encoderID int, gen uint64, cmd *exec.Cmd, stderr *LimitedBuffer, once *sync.Once, combinedRelease func(), headCancel context.CancelFunc, headProfile HwAccelProfile) {
	defer p.activeHeadsWg.Done()   // Signal that this head has completely exited
	defer once.Do(combinedRelease) // Always release the governor slot exactly once
	defer headCancel()             // Cancel the head context to free the soft-close goroutine

	err := cmd.Wait()

	// Classify the exit up front. Intentional terminations (head switches on seek,
	// session teardown, context cancellation) are a normal part of streaming — ffmpeg
	// reports them as exit code 255, a "killed" error, or via a cancelled context.
	// They must NOT be mistaken for a hardware-acceleration failure.
	var exitErr *exec.ExitError
	intentionalKill := (errors.As(err, &exitErr) && exitErr.ExitCode() == 255) ||
		ctx.Err() != nil || p.ctx.Err() != nil ||
		(err != nil && strings.Contains(err.Error(), "killed"))

	// We use the profile that this SPECIFIC head used, not the global one.
	hwProfile := headProfile
	isHwAccelEnabled := hwProfile.Name != "disabled"

	// Only fall back to CPU on a GENUINE hardware-acceleration failure. Two guards
	// prevent spuriously disabling a perfectly working GPU:
	//  1. intentionalKill — seek head-switches, session teardown and context
	//     cancellation kill the ffmpeg process mid-stream; a dying CUDA/NVENC ffmpeg
	//     can flush "cuda ... failed" style noise to stderr that must NOT be read as
	//     a real failure. (Previously the intentionalKill classification was computed
	//     but never applied here.)
	//  2. re-probe — a single transient failure (temporary session exhaustion, a
	//     one-off decode hiccup) must not permanently disable the encoder for the
	//     whole session. Before committing to CPU we re-run the minimal encoder probe;
	//     if the GPU still encodes, we keep the profile and let GetSegment retry on
	//     GPU (the `case err != nil` branch below closes killCh to trigger that).
	if isHwAccelEnabled && !intentionalKill && DetectHwAccelFailure(stderr.String()) {
		streak := p.settings.RecordHwFailure()
		encoderAlive := testEncoder(p.settings.FfmpegPath, encoderName(hwProfile))
		if hwFallbackNeeded(encoderAlive, streak) {
			p.logger.Warn().Int("eid", encoderID).
				Str("hwaccel", FormatHwAccelSummary(hwProfile)).
				Int("streak", streak).
				Str("ffmpeg_error", stderr.String()).
				Msg("cassette: hardware acceleration failed, falling back to CPU...")
			p.settings.SetHwAccel(FallbackToCPU("superfast"))
			notifier.Global().Notify(notifier.TypeMediastream, "Aceleración por hardware desactivada",
				fmt.Sprintf("FFmpeg falló usando %s; la transcodificación continúa por CPU.", hwProfile.Name))
		} else {
			p.logger.Warn().Int("eid", encoderID).
				Str("hwaccel", FormatHwAccelSummary(hwProfile)).
				Int("streak", streak).
				Str("ffmpeg_error", stderr.String()).
				Msg("cassette: hardware acceleration error but the encoder still answers, keeping GPU and retrying")
		}
	} else if err == nil {
		p.settings.ResetHwFailures()
	}

	switch {
	case errors.As(err, &exitErr) && exitErr.ExitCode() == 255:
		p.logger.Trace().Int("eid", encoderID).Msg("cassette: ffmpeg process terminated")
	case ctx.Err() != nil || p.ctx.Err() != nil:
		p.logger.Trace().Int("eid", encoderID).Msg("cassette: ffmpeg process killed intentionally")
	case err != nil && strings.Contains(err.Error(), "killed"):
		p.logger.Trace().Int("eid", encoderID).Msg("cassette: ffmpeg process killed intentionally")
	case err != nil:
		p.logger.Error().Int("eid", encoderID).
			Err(fmt.Errorf("%s: %s", err, stderr.String())).
			Msg("cassette: ffmpeg process failed")

		// If it's a real failure (not killed intentionally), notify GetSegment to retry immediately
		p.headsMu.Lock()
		select {
		case <-p.killCh:
		default:
			close(p.killCh)
		}
		p.headsMu.Unlock()
	default:
		p.logger.Trace().Int("eid", encoderID).Str("pipeline", p.label).
			Msg("cassette: ffmpeg process exited cleanly")
	}

	p.headsMu.Lock()
	defer p.headsMu.Unlock()
	if p.heads[encoderID].gen == gen {
		p.heads[encoderID] = deletedHead
	}
}

// helpers

func toSegmentStr(times []float64) string {
	parts := make([]string, len(times))
	for i, t := range times {
		parts[i] = fmt.Sprintf("%.6f", t)
	}
	return strings.Join(parts, ",")
}
