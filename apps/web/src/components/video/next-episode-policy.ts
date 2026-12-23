import type { Chapter } from "./skip-windows"
import { isMovieFormat, isOutroChapter, isPreviewChapter } from "./skip-windows"

interface SegmentStatus {
    remaining: number
    progress: number
}

/** Segundos restantes y % 0-100 dentro de una ventana [start, end). */
export function getSegmentStatus(curr: number, start: number, end: number): SegmentStatus {
    return {
        remaining: Math.ceil(end - curr),
        progress: Math.round(((curr - start) / Math.max(1, end - start)) * 100),
    }
}

/** Estamos lo bastante cerca del final como para pre-cargar el siguiente episodio. */
export function isNearEnd(total: number, curr: number, edStart?: number): boolean {
    return total > 0 && (total - curr <= 180 || (edStart != null && edStart - curr <= 90))
}

interface NextEpisodePolicy {
    mediaFormat?: string | null
    isQueuePlayback?: boolean
    marathonMode: boolean
    hasNextEpisode: boolean
    total: number
    curr: number
    inEdWindow: boolean
}

function isBlockedStandaloneMovie(mediaFormat?: string | null, isQueuePlayback?: boolean): boolean {
    return isMovieFormat(mediaFormat) && !isQueuePlayback
}

/** Visibilidad del panel "Up next" + countdown. */
export function shouldShowNextEpisode(p: NextEpisodePolicy): boolean {
    // Maratón: transición continua, sin tarjeta ni cuenta regresiva.
    const nextThreshold = 15
    return (
        !isBlockedStandaloneMovie(p.mediaFormat, p.isQueuePlayback) &&
        !p.marathonMode &&
        p.hasNextEpisode &&
        ((p.total > 0 && p.total - p.curr <= nextThreshold) || p.inEdWindow)
    )
}

interface AutoAdvancePolicy {
    marathonMode: boolean
    hasNextEpisode: boolean
    hasOnNext: boolean
    mediaFormat?: string | null
    isQueuePlayback?: boolean
    ended: boolean
    total: number
    curr: number
}

/** Avance automático al terminar (modo maratón, últimos 3s o ended). */
export function shouldAutoAdvanceMarathon(p: AutoAdvancePolicy): boolean {
    return (
        p.marathonMode &&
        p.hasNextEpisode &&
        p.hasOnNext &&
        !isBlockedStandaloneMovie(p.mediaFormat, p.isQueuePlayback) &&
        (p.ended || (p.total > 0 && p.total - p.curr <= 3))
    )
}

/** Detecta si existe una escena post-créditos real (>= 5 s) después del ending. */
export function hasPostCreditsChapter(chapters: readonly Chapter[], edEnd: number): boolean {
    return chapters.some(
        (c) =>
            c.startTime >= edEnd - 2 &&
            c.endTime - c.startTime >= 5 &&
            !isOutroChapter(c) &&
            !isPreviewChapter(c)
    )
}

interface OutroAdvancePolicy {
    marathonMode: boolean
    autoSkipOutroPref: boolean
    autoPlayNextEpisode: boolean
    hasNextEpisode: boolean
    hasOnNext: boolean
    mediaFormat?: string | null
    isQueuePlayback?: boolean
    chapters: readonly Chapter[]
    edEnd: number
}

/** Determina si al saltar el outro se debe avanzar al siguiente episodio en vez de hacer seek dentro del actual. */
export function shouldOutroAdvanceToNext(p: OutroAdvancePolicy): boolean {
    if (!p.hasNextEpisode || !p.hasOnNext || isBlockedStandaloneMovie(p.mediaFormat, p.isQueuePlayback)) {
        return false
    }
    if (p.marathonMode) return true
    if (p.autoSkipOutroPref && p.autoPlayNextEpisode) {
        return !hasPostCreditsChapter(p.chapters, p.edEnd)
    }
    return false
}

interface PreviewAdvancePolicy {
    marathonMode: boolean
    autoSkipOutroPref: boolean
    autoPlayNextEpisode: boolean
    hasNextEpisode: boolean
    hasOnNext: boolean
    mediaFormat?: string | null
    isQueuePlayback?: boolean
    chapters: readonly Chapter[]
    total: number
    previewEnd: number
}

/** Determina si al entrar en un adelanto al final del episodio conviene avanzar al siguiente en vez de pausar en EOF. */
export function shouldPreviewAdvanceToNext(p: PreviewAdvancePolicy): boolean {
    if (!p.hasNextEpisode || !p.hasOnNext || isBlockedStandaloneMovie(p.mediaFormat, p.isQueuePlayback)) {
        return false
    }
    if (!(p.total > 0 && p.total - p.previewEnd <= 5)) {
        return false
    }
    if (hasPostCreditsChapter(p.chapters, p.previewEnd)) {
        return false
    }
    return p.marathonMode || (p.autoSkipOutroPref && p.autoPlayNextEpisode)
}
