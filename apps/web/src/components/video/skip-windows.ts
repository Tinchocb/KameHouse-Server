// Ventanas de skip OP/ED y detección de capítulos por nombre.
// Extraído de usePlayerSkip: funciones puras sin dependencias de React/stores.

const INTRO_REGEX = /^(op\d*|opening\d*|intro\d*)\b/i
const INTRO_WORD_REGEX = /\b(op\d*|opening\d*|intro\d*)\b/i
const OUTRO_REGEX = /^(ed\d*|ending\d*|credits|créditos|outro\d*)\b/i
const OUTRO_WORD_REGEX = /\b(ed\d*|ending\d*|credits|créditos|outro\d*)\b/i

/** Tolerancia máxima (segundos) entre ED y avance para fundirlos en un solo salto. */
export const JOIN_GAP_TOLERANCE_S = 5
/** Tolerancia máxima (segundos) entre OP y resumen para fundirlos en una sola ventana de apertura. */
export const OPENING_MERGE_GAP_S = 25
/** Arranque cercano a t=0 (fade-in o lead-in instrumental) que se ajusta a 00:00 salvo cold open real. */
export const INTRO_START_SNAP_S = 6
/** Límites de sanidad para OPs no manuales. */
export const OP_MIN_DURATION_S = 15
export const OP_MAX_DURATION_S = 300
/** Máximo hueco (segundos) tras el fin de un OP válido para aceptar un recap comunitario de AniSkip.
 * Descarta recaps falsos en mitad del episodio (ej. DBS E001 143.33–233.33s tras un OP que acaba en ~85–93s)
 * sin rechazar resúmenes legítimos separados por una escena corta (~30s). */
export const ANISKIP_RECAP_MAX_GAP_AFTER_OP_S = 45
const ANISKIP_RECAP_MAX_START_S = 300
const ANISKIP_RECAP_MAX_DURATION_S = 240
const FILE_MEASURED_SOURCES = new Set(["manual", "animethemes", "fpcross", "subtitle", "fingerprint"])

function isFileMeasuredSource(source: string | undefined): boolean {
    return source !== undefined && FILE_MEASURED_SOURCES.has(source)
}
export const OP_MAX_START_S = 360
export const OP_SUBTITLE_MAX_START_S = 240
export const OP_SUBTITLE_MAX_END_S = 360
/** Límites estrictos para OPs propagados/heurísticos: evitan que una marca tardía bloquee t=0 o el fallback. */
export const OP_PROPAGATED_MAX_START_S = 180
export const OP_PROPAGATED_MAX_END_S = 260
/** Límites de sanidad para EDs no manuales en episodios de TV (>= 600s). */
export const ED_MIN_DURATION_S = 30
export const ED_MAX_DURATION_S = 180
export const ED_MAX_START_LEAD_S = 480
export const ED_MAX_END_LEAD_S = 240
export const ED_GUARD_MIN_EPISODE_S = 600

export interface SkipWindow {
    startTime: number
    endTime: number
    source: string
}

export interface Chapter {
    startTime: number
    endTime: number
    name: string
    type?: string
}

/**
 * Ajusta a 00:00 una intro/resumen que inicia dentro de los primeros segundos (lead-in
 * instrumental o retraso de subtítulos), salvo que exista un capítulo previo distinto
 * (cold open real) antes de `startTime`.
 */
export function snapSmallIntroStart(startTime: number, chapters: readonly Chapter[] = []): number {
    if (!Number.isFinite(startTime) || startTime <= 0 || startTime > INTRO_START_SNAP_S) return startTime
    const hasColdOpenChapter = chapters.some(
        (c) =>
            !isIntroChapter(c) &&
            !isRecapChapter(c) &&
            Number.isFinite(c.startTime) &&
            Number.isFinite(c.endTime) &&
            c.endTime - c.startTime >= 1 &&
            c.endTime <= startTime + 0.5,
    )
    return hasColdOpenChapter ? startTime : 0
}

/** True para películas, OVAs y especiales independientes (sección Películas). */
export function isMovieFormat(mediaFormat?: string | null): boolean {
    const formatUpper = mediaFormat?.toUpperCase()
    return formatUpper === "MOVIE" || formatUpper === "SPECIAL" || formatUpper === "OVA"
}

/** Reject corrupt/stale marks before displaying, propagating or seeking them. */
export function isValidOpeningWindow(
    window: { startTime: number; endTime: number; source?: string },
    total = Infinity,
): boolean {
    if (!Number.isFinite(window.startTime) || !Number.isFinite(window.endTime)) return false
    if (window.startTime < 0 || window.endTime <= window.startTime) return false
    const duration = window.endTime - window.startTime
    if (duration > OP_MAX_DURATION_S || window.endTime > total) return false
    if (window.source === "manual") return true
    if (duration < OP_MIN_DURATION_S) return false
    if (window.source === "propagated" || window.source === "heuristic") {
        return window.startTime <= OP_PROPAGATED_MAX_START_S && window.endTime <= OP_PROPAGATED_MAX_END_S
    }
    if (window.source === "subtitle") {
        return window.startTime <= OP_SUBTITLE_MAX_START_S && window.endTime <= OP_SUBTITLE_MAX_END_S
    }
    return window.startTime <= OP_MAX_START_S
}

/**
 * Reject corrupt non-manual ED marks (mid-episode dialogue false positives, past-EOF offsets,
 * inverted or implausibly short/long intervals) before auto-skipping, rendering or caching them.
 */
export function isValidEndingWindow(
    window: { startTime: number; endTime: number; source?: string },
    total = Infinity,
    mediaFormat?: string | null,
): boolean {
    if (!Number.isFinite(window.startTime) || !Number.isFinite(window.endTime)) return false
    if (window.startTime < 0 || window.endTime <= window.startTime) return false
    const hasTotal = Number.isFinite(total) && total > 0
    if (hasTotal && window.startTime >= total) return false
    if (window.source === "manual") return true
    if (!hasTotal || isMovieFormat(mediaFormat) || total < ED_GUARD_MIN_EPISODE_S) return true
    if (mediaFormat == null && window.source === "chapters" && total > 3600) return true

    const effectiveEnd = Math.min(window.endTime, total)
    const duration = effectiveEnd - window.startTime
    if (duration < ED_MIN_DURATION_S || duration > ED_MAX_DURATION_S) return false
    if (window.startTime < total - ED_MAX_START_LEAD_S) return false
    if (effectiveEnd <= total - ED_MAX_END_LEAD_S) return false
    return true
}

/** Reject corrupt non-manual preview marks (mid-episode false positives or previews before/inside ED). */
export function isValidPreviewWindow(
    window: { startTime: number; endTime: number; source?: string },
    total = Infinity,
    activeEd?: { startTime: number; endTime: number },
): boolean {
    if (!validRecapInterval(window)) return false
    if (window.source === "manual" || window.source === "chapters") return true
    const hasTotal = Number.isFinite(total) && total > 0
    if (hasTotal) {
        if (window.startTime >= total) return false
        if (total >= ED_GUARD_MIN_EPISODE_S) {
            const effectiveEnd = Math.min(window.endTime, total)
            if (effectiveEnd - window.startTime > 120) return false
            if (window.startTime < total - ED_MAX_END_LEAD_S) return false
        }
    }
    if (activeEd && Number.isFinite(activeEd.startTime) && Number.isFinite(activeEd.endTime) && activeEd.endTime > activeEd.startTime) {
        if (window.startTime < activeEd.startTime) return false
        if (window.endTime <= activeEd.endTime) return false
    }
    return true
}

/** Join adjacent opening/recap marks (tolera hasta 5s de transición/título) without skipping intervening story scenes. */
export function extendOpeningSkip(end: number, next: SkipWindow | undefined, total: number): number {
    const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
    if (
        !next ||
        !Number.isFinite(next.startTime) ||
        !Number.isFinite(next.endTime) ||
        next.startTime < 0 ||
        next.endTime <= next.startTime ||
        next.endTime - next.startTime > 300 ||
        next.endTime > effectiveTotal + 2 ||
        next.endTime <= end ||
        next.startTime > end + JOIN_GAP_TOLERANCE_S
    ) {
        return end
    }
    return Math.min(effectiveTotal, next.endTime)
}

/** Join adjacent outro/preview marks without skipping intervening story scenes. */
export function extendOutroSkip(end: number, chapters: readonly Chapter[], total: number, preview?: SkipWindow): number {
    const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
    let target = end
    for (const c of chapters) {
        if (
            isPreviewChapter(c) &&
            validRecapInterval(c) &&
            c.endTime <= effectiveTotal + 2 &&
            c.endTime > target &&
            c.startTime <= target + JOIN_GAP_TOLERANCE_S
        ) {
            target = Math.min(effectiveTotal, c.endTime)
        }
    }
    if (
        preview &&
        validRecapInterval(preview) &&
        preview.endTime <= effectiveTotal + 2 &&
        preview.endTime > target &&
        preview.startTime <= target + JOIN_GAP_TOLERANCE_S
    ) {
        target = Math.min(effectiveTotal, preview.endTime)
    }
    return target
}

export function resolveActiveOp(
    skipTimesOp: SkipWindow | undefined,
    total: number,
    mediaFormat?: string | null,
    chapters: readonly Chapter[] = [],
): SkipWindow | undefined {
    if (skipTimesOp && isValidOpeningWindow(skipTimesOp, total > 0 ? total : Infinity)) {
        const snappedStart = snapSmallIntroStart(skipTimesOp.startTime, chapters)
        return snappedStart !== skipTimesOp.startTime
            ? { ...skipTimesOp, startTime: snappedStart }
            : skipTimesOp
    }
    if (isMovieFormat(mediaFormat)) return undefined
    // D8: Anime TV OPs usually last exactly 85-90s. The old 12% calculation
    // was crude. We apply this heuristic only if the video is >10 mins (600s).
    if (total > 600) return { startTime: 0, endTime: 85, source: "heuristic" }
    return undefined
}

/** Returns the effective ED/outro window: explicit AniSkip data → chapter → heuristic.
 * Cuando el outro corre hasta el final del episodio (o el fin es desconocido/malformado),
 * se lleva hasta `total` completo para no dejar los últimos segundos sin saltar. Si hay
 * una marca medida antes del final (p. ej. escena post-créditos o avance), se respeta tal cual. */
export function resolveActiveEd(skipTimesEd: SkipWindow | undefined, total: number, mediaFormat?: string | null): SkipWindow | undefined {
    const hasTotal = Number.isFinite(total) && total > 0
    const getHeuristicEd = (): SkipWindow | undefined => {
        if (isMovieFormat(mediaFormat)) return undefined
        if (hasTotal && total > 300) {
            const edDuration = Math.min(95, total * 0.08)
            return { startTime: total - edDuration, endTime: total, source: "heuristic" }
        }
        return undefined
    }

    if (skipTimesEd) {
        const start = skipTimesEd.startTime
        if (!Number.isFinite(start) || start < 0 || !Number.isFinite(skipTimesEd.endTime)) {
            return getHeuristicEd()
        }
        // Outro starting at/after the end of the video is unusable — fallback to heuristic.
        if (hasTotal && start >= total) return getHeuristicEd()

        let parsedEndTime = skipTimesEd.endTime
        // Reject inverted or zero-length non-manual marks instead of expanding them to EOF.
        if (parsedEndTime <= start) {
            if (skipTimesEd.source !== "manual") return getHeuristicEd()
            if (!hasTotal) return undefined
            parsedEndTime = total
        } else if (skipTimesEd.source === "aniskip" && parsedEndTime <= start + 10) {
            // Many AniSkip entries have malformed ed.endTime (e.g., 1s after startTime).
            if (!hasTotal) return undefined
            parsedEndTime = total
        }

        if (!hasTotal) {
            return { startTime: start, endTime: parsedEndTime, source: skipTimesEd.source }
        }

        const endTime = parsedEndTime >= total - 0.5
            ? Math.max(start + 1, total)
            : Math.min(Math.max(parsedEndTime, start + 1), total)
        const candidate: SkipWindow = { startTime: start, endTime, source: skipTimesEd.source }
        if (!isValidEndingWindow(candidate, total, mediaFormat)) {
            return getHeuristicEd()
        }
        return candidate
    }
    return getHeuristicEd()
}

export function shouldAutoSkip(source: string): boolean {
    return ["manual", "fingerprint", "aniskip", "chapters", "propagated", "animethemes", "fpcross", "subtitle"].includes(source)
}

/** Outro auto-skip behaves the same as intro auto-skip.
 * Heuristic sources require manual user interaction and are not auto-skipped. */
export function shouldAutoSkipOutro(source: string): boolean {
    return shouldAutoSkip(source)
}

/** Returns true if the chapter name/type matches an intro/opening pattern */
export function isIntroChapter(c: Chapter): boolean {
    const n = c.name.toLowerCase()
    return c.type === "opening" || INTRO_REGEX.test(n) || INTRO_WORD_REGEX.test(n)
}

/** Returns true if the chapter name/type matches an outro/ending pattern */
export function isOutroChapter(c: Chapter): boolean {
    const n = c.name.toLowerCase()
    return c.type === "ending" || OUTRO_REGEX.test(n) || OUTRO_WORD_REGEX.test(n)
}

/** Finds the first chapter from the list that matches intro patterns */
export function findIntroChapter(chapters: Chapter[]): Chapter | undefined {
    return chapters.find(c => isIntroChapter(c) && isValidOpeningWindow({ startTime: c.startTime, endTime: c.endTime, source: "chapters" }))
}

/** Finds the first non-degenerate chapter from the list that matches outro patterns */
export function findOutroChapter(chapters: Chapter[]): Chapter | undefined {
    return chapters.find(
        c => isOutroChapter(c) && Number.isFinite(c.startTime) && Number.isFinite(c.endTime) && c.endTime - c.startTime >= 1,
    )
}


// ─── Resolución de ventanas (AniSkip → capítulos → caché de la serie) ──────────

/** Intervalo devuelto por AniSkip (solo los campos que se usan). */
interface AniSkipInterval {
    startTime: number
    endTime: number
}

/** Lo que devuelve useAniSkipTimes, reducido a lo que la resolución necesita. */
export interface AniSkipWindows {
    op?: AniSkipInterval
    ed?: AniSkipInterval
    recap?: AniSkipInterval
    preview?: AniSkipInterval
    opSource?: string
    edSource?: string
    recapSource?: string
    previewSource?: string
    edEpisodeLength?: number
}

/**
 * Re-ancla un intervalo si la duración local difiere del archivo fuente (>= 0.5 s).
 * OP se ancla al inicio (duración absoluta desde t=0); ED se ancla al final del episodio.
 */
export function normalizeInterval(
    interval: AniSkipInterval,
    sourceLen: number,
    localLen: number,
    anchor: "start" | "end",
): AniSkipInterval {
    if (!sourceLen || !localLen || sourceLen <= 0 || localLen <= 0) return interval
    if (Math.abs(sourceLen - localLen) < 0.5) return interval

    if (anchor === "end") {
        const offsetStartFromEnd = sourceLen - interval.startTime
        const offsetEndFromEnd = sourceLen - interval.endTime

        const newStart = Math.max(0, localLen - offsetStartFromEnd)
        const newEnd = Math.min(localLen, localLen - offsetEndFromEnd)

        if (newStart >= newEnd) return interval

        return { startTime: newStart, endTime: newEnd }
    }
    return interval
}

/** Un resumen necesita marcas explícitas; no se deduce del espacio anterior al OP. */
export function isRecapChapter(c: Chapter): boolean {
    return !isIntroChapter(c) && !isOutroChapter(c) && (
        c.type === "recap" || c.type === "prologue" ||
        /\b(recap|resumen|prologue|previously|anteriormente|story so far)\b|prólogo|historia hasta ahora/i.test(c.name)
    )
}

const INTERMEDIATE_OPENING_CHAPTER_REGEX =
    /\b(eyecatch|eye-catch|commercial|sponsors?|title\s*card|titlecard|title|publicidad|patrocinio|intermedio|logo|bumper)\b|t[ií]tulo/i

/** Capítulos intermedios breves (título, eyecatch, sponsor, bumper) que forman parte de la apertura continua. */
export function isIntermediateOpeningChapter(c: Chapter): boolean {
    if (isIntroChapter(c) || isRecapChapter(c) || isOutroChapter(c) || isPreviewChapter(c)) {
        return false
    }
    return c.type === "sponsor" || INTERMEDIATE_OPENING_CHAPTER_REGEX.test(c.name)
}

/** Only explicit chapter labels identify a next-episode preview. */
export function isPreviewChapter(c: Chapter): boolean {
    return c.type === "preview" || /\b(preview|avance|adelanto|next episode)\b|pr[oó]ximo (cap[ií]tulo|episodio)/i.test(c.name)
}

export function findActivePreview(chapters: Chapter[], time: number, total: number): Chapter | undefined {
    return chapters.find(c => isPreviewChapter(c) && validRecapInterval(c) &&
        c.endTime <= total && time >= c.startTime && time < c.endTime)
}

/** Lo que el servidor encontró en los subtítulos ASS del comienzo del episodio. */
export interface TitleCard {
    /** Segundo en que aparece la placa del título; -1 si no se encontró. */
    titleStart: number
    /** Fin de la última línea de canción anterior a la placa; 0 si no se vio ninguna. */
    songEnd: number
}

const TITLE_CARD_RECAP_MIN_S = 10
const TITLE_CARD_RECAP_MAX_S = 180

/**
 * Resumen deducido de la placa del título: va del fin del opening a la placa. El inicio
 * es el fin de la intro conocida o, si no hay, el fin del karaoke del opening. Un tramo
 * de menos de 10 s (el título sigue al opening: no hay resumen) o de más de 3 min (eso ya
 * es episodio) no se toma por resumen.
 */
export function recapFromTitleCard(card: TitleCard | undefined, op: SkipWindow | undefined): SkipWindow | undefined {
    if (!card || !Number.isFinite(card.titleStart) || card.titleStart <= 0) return undefined
    const opEnd = op && isValidOpeningWindow(op) ? op.endTime : undefined
    const startTime = opEnd ?? (card.songEnd > 0 ? card.songEnd : undefined)
    if (startTime === undefined) return undefined
    const length = card.titleStart - startTime
    if (length < TITLE_CARD_RECAP_MIN_S || length > TITLE_CARD_RECAP_MAX_S) return undefined
    return { startTime, endTime: card.titleStart, source: "subtitle" }
}

/** Resumen: capítulo del archivo → AniSkip / subtítulos → placa del título en los subtítulos. */
export function resolveRecapWindow(
    aniskip: AniSkipWindows | undefined,
    chapters: Chapter[],
    titleCard?: TitleCard,
    op?: SkipWindow,
): SkipWindow | undefined {
    const chapter = chapters.find(c => isRecapChapter(c) && validRecapInterval(c) && c.endTime - c.startTime >= 1)
    if (chapter) return { startTime: chapter.startTime, endTime: chapter.endTime, source: "chapters" }
    if (aniskip?.recap && validRecapInterval(aniskip.recap)) {
        const source = aniskip.recapSource ?? "aniskip"
        const isCommunityRecap = source === "aniskip"
        const recapDur = aniskip.recap.endTime - aniskip.recap.startTime
        const validNonHeuristicOp = op && op.source !== "heuristic" && isValidOpeningWindow(op)
        const isBogusCommunityRecap =
            isCommunityRecap &&
            (aniskip.recap.startTime > ANISKIP_RECAP_MAX_START_S ||
                recapDur > ANISKIP_RECAP_MAX_DURATION_S ||
                (validNonHeuristicOp && aniskip.recap.startTime - op.endTime > ANISKIP_RECAP_MAX_GAP_AFTER_OP_S))
        if (!isBogusCommunityRecap) {
            return { ...aniskip.recap, source }
        }
    }
    return recapFromTitleCard(titleCard, op)
}

/** Avance del próximo episodio: capítulo del archivo → subtítulos guardados en DB. */
export function resolvePreviewWindow(
    aniskip: AniSkipWindows | undefined,
    chapters: Chapter[],
    duration?: number,
    activeEd?: { startTime: number; endTime: number },
): SkipWindow | undefined {
    const chapter = chapters.find(c => isPreviewChapter(c) && validRecapInterval(c))
    if (chapter) return { startTime: chapter.startTime, endTime: chapter.endTime, source: "chapters" }
    if (aniskip?.preview) {
        const candidate: SkipWindow = { ...aniskip.preview, source: aniskip.previewSource ?? "subtitle" }
        const effectiveTotal = duration && Number.isFinite(duration) && duration > 0 ? duration : Infinity
        if (isValidPreviewWindow(candidate, effectiveTotal, activeEd)) {
            return candidate
        }
    }
    return undefined
}

function validRecapInterval(interval: AniSkipInterval): boolean {
    return Number.isFinite(interval.startTime) && Number.isFinite(interval.endTime) &&
        interval.startTime >= 0 && interval.endTime > interval.startTime
}

/** Tiempos aprendidos de otros episodios de la misma serie (skip-times-store). */
interface CachedSeriesSkipTimes {
    opStart?: number
    opEnd?: number
    edOffset?: number
    edEnd?: number
    edDuration?: number
}

/**
 * Ventana de intro: fuentes medidas en el archivo (manual, animethemes, fpcross,
 * subtitle fiable) → capítulo "OP/Intro" embebido en el MKV → AniSkip comunitario
 * → propagado (caché de la serie) → heurístico.
 */
export function resolveOpWindow(
    aniskip: AniSkipWindows | undefined,
    chapters: Chapter[],
    cached: CachedSeriesSkipTimes | undefined,
): SkipWindow | undefined {
    const chap = findIntroChapter(chapters)
    let validDbOp: SkipWindow | undefined
    if (aniskip?.op) {
        const candidate: SkipWindow = {
            startTime: aniskip.op.startTime,
            endTime: aniskip.op.endTime,
            source: aniskip.opSource ?? "aniskip",
        }
        if (isValidOpeningWindow(candidate)) {
            validDbOp = candidate
        }
    }

    if (validDbOp && isFileMeasuredSource(validDbOp.source)) {
        return validDbOp
    }
    if (chap) return { startTime: chap.startTime, endTime: chap.endTime, source: "chapters" }
    if (validDbOp && validDbOp.source !== "heuristic" && validDbOp.source !== "propagated") {
        return validDbOp
    }
    if (validDbOp && validDbOp.source === "propagated") {
        return validDbOp
    }
    if (cached && typeof cached.opStart === "number" && typeof cached.opEnd === "number") {
        const candidate: SkipWindow = { startTime: cached.opStart, endTime: cached.opEnd, source: "propagated" }
        if (isValidOpeningWindow(candidate)) {
            return candidate
        }
    }
    if (validDbOp) return validDbOp
    return undefined
}

/**
 * Ventana de outro: fuentes medidas en el archivo → capítulo "Ending" embebido en el MKV
 * → AniSkip comunitario → propagado (caché de la serie) → heurístico.
 * Si AniSkip no trae fin (0), se usa la duración del video.
 * La caché de la serie solo vale con duración conocida, porque el fin por defecto es la duración.
 */
export function resolveEdWindow(
    aniskip: AniSkipWindows | undefined,
    chapters: Chapter[],
    cached: CachedSeriesSkipTimes | undefined,
    duration: number,
    mediaFormat?: string | null,
): SkipWindow | undefined {
    const hasDuration = Number.isFinite(duration) && duration > 0
    const chap = chapters.find(
        c =>
            isOutroChapter(c) &&
            Number.isFinite(c.startTime) &&
            Number.isFinite(c.endTime) &&
            c.endTime - c.startTime >= 1 &&
            (!hasDuration || isValidEndingWindow({ startTime: c.startTime, endTime: c.endTime, source: "chapters" }, duration, mediaFormat)),
    )

    let validDbEd: SkipWindow | undefined
    if (aniskip?.ed) {
        const source = aniskip.edSource ?? "aniskip"
        const rawEnd = aniskip.ed.endTime > 0 ? aniskip.ed.endTime : (hasDuration ? duration : 0)
        const base = { startTime: aniskip.ed.startTime, endTime: rawEnd }
        const normalized =
            hasDuration && aniskip.edEpisodeLength && aniskip.edEpisodeLength > 0 && base.endTime > base.startTime
                ? normalizeInterval(base, aniskip.edEpisodeLength, duration, "end")
                : base
        const clampedEnd =
            hasDuration && normalized.startTime < duration && normalized.endTime > duration && normalized.endTime <= duration + 2
                ? duration
                : normalized.endTime
        const candidate: SkipWindow = { startTime: normalized.startTime, endTime: clampedEnd, source }
        const validationEnd =
            hasDuration && source === "aniskip" && clampedEnd > normalized.startTime && clampedEnd <= normalized.startTime + 10
                ? duration
                : clampedEnd
        if (!hasDuration || isValidEndingWindow({ startTime: candidate.startTime, endTime: validationEnd, source }, duration, mediaFormat)) {
            validDbEd = candidate
        }
    }

    if (validDbEd && isFileMeasuredSource(validDbEd.source)) {
        return validDbEd
    }
    if (chap) return { startTime: chap.startTime, endTime: chap.endTime, source: "chapters" }
    if (validDbEd && validDbEd.source !== "heuristic" && validDbEd.source !== "propagated") {
        return validDbEd
    }
    if (validDbEd && validDbEd.source === "propagated") {
        return validDbEd
    }
    if (hasDuration && cached && typeof cached.edOffset === "number" && cached.edOffset > 0) {
        const rawEnd = (typeof cached.edEnd === "number" && cached.edEnd > 0) ? cached.edEnd : duration
        const base = { startTime: cached.edOffset, endTime: rawEnd }
        const normalized =
            cached.edDuration && cached.edDuration > 0 && base.endTime > base.startTime
                ? normalizeInterval(base, cached.edDuration, duration, "end")
                : base
        const endTime = normalized.startTime < duration && normalized.endTime > duration
            ? duration
            : normalized.endTime
        const candidate: SkipWindow = { startTime: normalized.startTime, endTime, source: "propagated" }
        if (isValidEndingWindow(candidate, duration, mediaFormat)) {
            return candidate
        }
    }
    if (validDbEd) return validDbEd
    return undefined
}

export interface UnifiedOpeningWindow {
    startTime: number
    endTime: number
    includesOp: boolean
    includesRecap: boolean
    includesMergedOpRecap: boolean
    canAutoSkip: boolean
    source: string
    opWindow?: SkipWindow
    recapWindow?: SkipWindow
    /** Resumen separado del OP por >25s o por un capítulo narrativo intermedio. */
    standaloneRecap?: SkipWindow
}

export interface ResolveUnifiedOpeningInput {
    skipTimesOp?: SkipWindow
    skipTimesRecap?: SkipWindow
    chapters?: readonly Chapter[]
    total: number
    mediaFormat?: string | null
    /** Si es false (p. ej. en SeekBar), no inventa la ventana heurística 0..85 cuando no hay OP explícito. */
    allowHeuristicFallback?: boolean
}

function hasStoryChapterBetween(chapters: readonly Chapter[], gapStart: number, gapEnd: number): boolean {
    if (gapEnd <= gapStart) return false
    return chapters.some((c) => {
        if (
            isIntroChapter(c) ||
            isRecapChapter(c) ||
            isIntermediateOpeningChapter(c) ||
            isOutroChapter(c) ||
            isPreviewChapter(c)
        ) {
            return false
        }
        if (!Number.isFinite(c.startTime) || !Number.isFinite(c.endTime)) return false
        if (c.endTime - c.startTime < 8) return false
        // Capítulo narrativo discreto contenido en el hueco (excluye capítulos contenedor como "Episodio 85..1200").
        return c.startTime >= gapStart - 1 && c.endTime <= gapEnd + 1
    })
}

function extendOpeningEndWithIntermediateChapters(
    startTime: number,
    endTime: number,
    chapters: readonly Chapter[],
    effectiveTotal: number,
    boundLimit: number,
): number {
    let target = endTime
    let extended = true
    while (extended) {
        extended = false
        for (const c of chapters) {
            if (!isIntermediateOpeningChapter(c)) continue
            if (!Number.isFinite(c.startTime) || !Number.isFinite(c.endTime) || c.endTime <= c.startTime) continue
            if (c.endTime - c.startTime > 30) continue
            if (c.startTime < startTime || c.endTime > boundLimit) continue
            if (c.endTime > target && c.startTime <= target + JOIN_GAP_TOLERANCE_S) {
                target = Math.min(effectiveTotal, c.endTime)
                extended = true
            }
        }
    }
    return target
}

/**
 * Resuelve la ventana de apertura unificada combinando OP y resumen en un único intervalo
 * continuo cuando se solapan o están separados por <= OPENING_MERGE_GAP_S (25s) sin un
 * capítulo narrativo intermedio, absorbiendo placas de título o bumpers adyacentes.
 * Suprime un OP heurístico (0..85) si existe un resumen real.
 */
export function resolveUnifiedOpeningWindow({
    skipTimesOp,
    skipTimesRecap,
    chapters = [],
    total,
    mediaFormat,
    allowHeuristicFallback = true,
}: ResolveUnifiedOpeningInput): UnifiedOpeningWindow | undefined {
    const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
    const boundLimit = Number.isFinite(effectiveTotal) ? effectiveTotal + 2 : Infinity
    const isMovie = isMovieFormat(mediaFormat)

    let validRecap: SkipWindow | undefined
    if (!isMovie && skipTimesRecap && validRecapInterval(skipTimesRecap) && skipTimesRecap.endTime <= boundLimit) {
        const snappedStart = snapSmallIntroStart(skipTimesRecap.startTime, chapters)
        const clampedEnd = Math.min(effectiveTotal, skipTimesRecap.endTime)
        if (clampedEnd > snappedStart) {
            validRecap = {
                startTime: snappedStart,
                endTime: clampedEnd,
                source: skipTimesRecap.source,
            }
        }
    }

    let activeOp: SkipWindow | undefined
    if (skipTimesOp && isValidOpeningWindow(skipTimesOp, boundLimit)) {
        const snappedStart = snapSmallIntroStart(skipTimesOp.startTime, chapters)
        const clampedEnd = Math.min(effectiveTotal, skipTimesOp.endTime)
        if (clampedEnd > snappedStart) {
            activeOp = {
                ...skipTimesOp,
                startTime: snappedStart,
                endTime: clampedEnd,
            }
        }
    } else if (allowHeuristicFallback && !isMovie && Number.isFinite(effectiveTotal) && effectiveTotal > 600) {
        activeOp = { startTime: 0, endTime: 85, source: "heuristic" }
    }

    // Un OP heurístico ciego (0..85) no debe colisionar ni partir un resumen real cuando no hay OP real.
    if (activeOp?.source === "heuristic" && validRecap && validRecap.source !== "heuristic") {
        activeOp = undefined
    }

    if (!activeOp && !validRecap) return undefined

    if (activeOp && !validRecap) {
        const endTime = extendOpeningEndWithIntermediateChapters(
            activeOp.startTime,
            activeOp.endTime,
            chapters,
            effectiveTotal,
            boundLimit,
        )
        return {
            startTime: activeOp.startTime,
            endTime,
            includesOp: true,
            includesRecap: false,
            includesMergedOpRecap: false,
            canAutoSkip: shouldAutoSkip(activeOp.source),
            source: activeOp.source,
            opWindow: activeOp,
        }
    }

    if (!activeOp && validRecap) {
        const endTime = extendOpeningEndWithIntermediateChapters(
            validRecap.startTime,
            validRecap.endTime,
            chapters,
            effectiveTotal,
            boundLimit,
        )
        return {
            startTime: validRecap.startTime,
            endTime,
            includesOp: false,
            includesRecap: true,
            includesMergedOpRecap: false,
            canAutoSkip: shouldAutoSkip(validRecap.source),
            source: validRecap.source,
            recapWindow: validRecap,
        }
    }

    // Ambas ventanas existen (OP real + Resumen real)
    if (!activeOp || !validRecap) return undefined
    const op = activeOp
    const recap = validRecap
    const opFirst = op.startTime <= recap.startTime
    const earlier = opFirst ? op : recap
    const later = opFirst ? recap : op
    const gap = later.startTime - earlier.endTime
    const shouldMerge =
        gap <= OPENING_MERGE_GAP_S &&
        (gap <= 0 || !hasStoryChapterBetween(chapters, earlier.endTime, later.startTime))

    if (shouldMerge) {
        const startTime = Math.min(op.startTime, recap.startTime)
        const endTime = extendOpeningEndWithIntermediateChapters(
            startTime,
            Math.max(op.endTime, recap.endTime),
            chapters,
            effectiveTotal,
            boundLimit,
        )
        return {
            startTime,
            endTime,
            includesOp: true,
            includesRecap: true,
            includesMergedOpRecap: true,
            canAutoSkip: shouldAutoSkip(op.source) && shouldAutoSkip(recap.source),
            source: opFirst ? op.source : recap.source,
            opWindow: op,
            recapWindow: recap,
        }
    }

    const opExtendedEnd = extendOpeningEndWithIntermediateChapters(
        op.startTime,
        op.endTime,
        chapters,
        effectiveTotal,
        opFirst ? Math.min(boundLimit, recap.startTime) : boundLimit,
    )
    const recapExtendedEnd = extendOpeningEndWithIntermediateChapters(
        recap.startTime,
        recap.endTime,
        chapters,
        effectiveTotal,
        !opFirst ? Math.min(boundLimit, op.startTime) : boundLimit,
    )
    const adjustedStandaloneRecap = recapExtendedEnd !== recap.endTime
        ? { ...recap, endTime: recapExtendedEnd }
        : recap

    return {
        startTime: op.startTime,
        endTime: opExtendedEnd,
        includesOp: true,
        includesRecap: false,
        includesMergedOpRecap: false,
        canAutoSkip: shouldAutoSkip(op.source),
        source: op.source,
        opWindow: op,
        standaloneRecap: adjustedStandaloneRecap,
    }
}

interface AutoStartOffsetInput {
    enabled: boolean
    skipTimesOp?: SkipWindow
    skipTimesRecap?: SkipWindow
    chapters: readonly Chapter[]
    duration: number
    mediaFormat?: string | null
}

/**
 * Calcula el segundo inicial efectivo si el episodio arranca con intro o resumen
 * auto-saltable en `t <= INTRO_START_SNAP_S` (salvo cold open real), evitando decodificar t=0 y luego hacer otro seek.
 */
export function computeAutoStartOffset({
    enabled,
    skipTimesOp,
    skipTimesRecap,
    chapters,
    duration,
    mediaFormat,
}: AutoStartOffsetInput): number {
    if (!enabled || isMovieFormat(mediaFormat)) return 0
    const total = duration > 0 ? duration : Infinity
    const introChap = findIntroChapter([...chapters])
    const effectiveOp = skipTimesOp ?? (introChap ? { startTime: introChap.startTime, endTime: introChap.endTime, source: "chapters" } : undefined)
    const unified = resolveUnifiedOpeningWindow({
        skipTimesOp: effectiveOp,
        skipTimesRecap,
        chapters,
        total,
        mediaFormat,
        allowHeuristicFallback: false,
    })
    if (!unified) return 0
    if (unified.startTime === 0 && unified.canAutoSkip) {
        return unified.endTime
    }
    if (unified.standaloneRecap && unified.standaloneRecap.startTime === 0 && shouldAutoSkip(unified.standaloneRecap.source)) {
        return unified.standaloneRecap.endTime
    }
    return 0
}
