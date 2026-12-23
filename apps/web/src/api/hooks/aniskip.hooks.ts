/**
 * AniSkip API hook
 * Fetches community-sourced skip times (OP/ED/recap) for anime episodes.
 * API docs: https://api.aniskip.com/v2
 *
 * Strategy: KameHouse uses Platform IDs (AniList). AniSkip requires MAL IDs.
 * We use `idMal` from `UnifiedMedia` if available.
 * If not available, we fall back to undefined (no skip times).
 */

import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { z } from "zod"
import { buildApiQuery } from "@/api/client/requests"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import {
    findIntroChapter,
    findOutroChapter,
    isValidEndingWindow,
    isValidOpeningWindow,
    normalizeInterval,
    type Chapter,
} from "@/components/video/skip-windows"

export { normalizeInterval }

/** Confianza mínima para tratar una fila `source="subtitle"` como confiable (descarta `dialogue_gap` 0.55). */
export const SUBTITLE_MIN_TRUSTED_CONFIDENCE = 0.75

// ─── Types ────────────────────────────────────────────────────────────────────

type AniSkipType = "op" | "ed" | "mixed-ed" | "mixed-op" | "recap"

interface AniSkipInterval {
    startTime: number
    endTime: number
}

interface AniSkipResult {
    interval: AniSkipInterval
    skipType: AniSkipType
    episodeLength: number
    votes?: number
}

interface AniSkipResponse {
    found: boolean
    results?: AniSkipResult[]
    statusCode: number
    message?: string
    error?: string
}

// Validación del borde externo (API comunitaria): skipType como string para
// tolerar tipos nuevos; lo desconocido se filtra al consumir, no al validar.
export const aniSkipResponseSchema = z.object({
    found: z.boolean(),
    results: z.array(z.object({
        interval: z.object({
            startTime: z.number(),
            endTime: z.number(),
        }).passthrough(),
        skipType: z.string(),
        episodeLength: z.number(),
        votes: z.number().optional(),
    }).passthrough()).optional(),
    statusCode: z.number(),
    message: z.string().optional(),
    error: z.string().optional(),
}).passthrough()

// ─── Fetcher ──────────────────────────────────────────────────────────────────

/**
 * Traduce MAL ID + número de episodio cuando AniSkip/MAL divide una serie continua.
 * Dragon Ball Z Kai (TMDB 167 eps) corresponde en MAL a 6033 (eps 1–98) y 22777
 * (The Final Chapters, eps 1–69 = ep 99–167).
 */
export function resolveAniSkipLookup(malId: number, episodeNumber: number): { malId: number; episodeNumber: number } {
    if (malId === 6033 && episodeNumber > 98) {
        return { malId: 22777, episodeNumber: episodeNumber - 98 }
    }
    return { malId, episodeNumber }
}

async function fetchAniSkipTimes(
    malId: number,
    episodeNumber: number,
): Promise<AniSkipResponse> {
    const { malId: lookupMalId, episodeNumber: lookupEpisode } = resolveAniSkipLookup(malId, episodeNumber)
    const types = ["op", "ed", "recap"].join("&types[]=")
    // episodeLength=0 desactiva el filtro estricto de duración en AniSkip (que devuelve
    // HTTP 400 si se omite o HTTP 404 si la duración difiere >~10s); luego normalizamos en local.
    const url = `https://api.aniskip.com/v2/skip-times/${lookupMalId}/${lookupEpisode}?types[]=${types}&episodeLength=0`

    const res = await fetch(url, { signal: AbortSignal.timeout(10000) })

    if (!res.ok) {
        // AniSkip returns 404 when no skip times found, and 400 for invalid
        // MAL id / episode numbers (e.g. an episode beyond the mapped range).
        // Neither is a real error for us — just treat as "no skip times".
        if (res.status === 404 || res.status === 400) {
            return { found: false, statusCode: res.status } as AniSkipResponse
        }
        throw new Error(`AniSkip API error: ${res.status}`)
    }

    const json: unknown = await res.json()
    const parsed = aniSkipResponseSchema.safeParse(json)
    if (!parsed.success) {
        return { found: false, statusCode: res.status }
    }
    return parsed.data as AniSkipResponse
}

// ─── Query Keys ───────────────────────────────────────────────────────────────

export const aniskipQueryKeys = {
    all: ["aniskip"] as const,
    times: (malId?: number | null, mediaId?: number | null, episodeNumber?: number | null) =>
        [...aniskipQueryKeys.all, malId ?? null, mediaId ?? null, episodeNumber ?? null, "recap"] as const,
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

interface UseAniSkipTimesOptions {
    /** MAL (MyAnimeList) ID — required for AniSkip queries */
    malId?: number | null
    /** 1-indexed episode number */
    episodeNumber?: number | null
    /** Duration of the video in seconds (optional, improves accuracy) */
    episodeDuration?: number
    /** Set to false to disable fetching */
    enabled?: boolean
    /** Local Media ID */
    mediaId?: number | null
    /** Capítulos embebidos del archivo; si ya cubren OP+ED, evita persistir AniSkip comunitario en DB. */
    chapters?: readonly Chapter[]
}

interface AniSkipTimes {
    /** Intro / Opening timestamps */
    op?: AniSkipInterval
    /** Outro / Ending timestamps */
    ed?: AniSkipInterval
    recap?: AniSkipInterval
    preview?: AniSkipInterval
    opSource?: string
    edSource?: string
    recapSource?: string
    previewSource?: string
    /** Duración fuente de AniSkip cuando aún no conocemos la duración local */
    edEpisodeLength?: number
    /** Whether any skip times were found */
    hasSkipTimes: boolean
}

interface CacheAniSkipTimesParams {
    mediaId?: number | null
    malId?: number | null
    episodeNumber: number
    op?: AniSkipInterval
    ed?: AniSkipInterval
    recap?: AniSkipInterval
    preview?: AniSkipInterval
    source?: string
    episodeDuration?: number
    confidence: number
}

function fireAndForgetCacheAniSkipTimes({
    mediaId,
    malId,
    episodeNumber,
    op,
    ed,
    recap,
    preview,
    source = "aniskip",
    episodeDuration,
    confidence,
}: CacheAniSkipTimesParams): void {
    if (!op && !ed && !recap) return

    let resolvedEdOffset = 0
    let resolvedEdEnd = 0
    if (ed) {
        resolvedEdOffset = ed.startTime
        resolvedEdEnd = ed.endTime ?? (episodeDuration ?? 0)
    }

    buildApiQuery<unknown, {
        mediaId?: number
        malId?: number
        episodeNumber: number
        opStart: number
        opEnd: number
        edOffset: number
        edEnd: number
        recapStart?: number
        recapEnd?: number
        previewStart?: number
        previewEnd?: number
        applyToSeason: boolean
        source: string
        confidence: number
    }>({
        endpoint: API_ENDPOINTS.MEDIASTREAM.SaveEpisodeSkipTimes.endpoint,
        method: API_ENDPOINTS.MEDIASTREAM.SaveEpisodeSkipTimes.methods[0],
        data: {
            mediaId: mediaId || undefined,
            malId: malId || undefined,
            episodeNumber,
            opStart: op?.startTime ?? 0,
            opEnd: op?.endTime ?? 0,
            edOffset: resolvedEdOffset,
            edEnd: resolvedEdEnd,
            ...(recap && recap.endTime > recap.startTime ? { recapStart: recap.startTime, recapEnd: recap.endTime } : {}),
            ...(preview && preview.endTime > preview.startTime ? { previewStart: preview.startTime, previewEnd: preview.endTime } : {}),
            applyToSeason: false,
            source,
            confidence,
        },
    }).catch(err => console.warn("Failed to cache AniSkip times in KameHouse:", err))
}

interface LocalSkipTimeResponse {
    id: number
    mediaId: number
    episodeNumber: number
    opStart: number
    opEnd: number
    edOffset: number
    edEnd: number
    recapStart?: number
    recapEnd?: number
    previewStart?: number
    previewEnd?: number
    source: string
    confidence: number
}

function chaptersCoverOpAndEd(chapters: readonly Chapter[] | undefined, episodeDuration?: number): boolean {
    if (!chapters || chapters.length === 0) return false
    const list = [...chapters]
    const introChap = findIntroChapter(list)
    const outroChap = findOutroChapter(list)
    if (!introChap || !outroChap) return false
    const hasKnownDuration = Boolean(episodeDuration && Number.isFinite(episodeDuration) && episodeDuration > 0)
    if (hasKnownDuration && episodeDuration) {
        if (!isValidOpeningWindow({ startTime: introChap.startTime, endTime: introChap.endTime, source: "chapters" }, episodeDuration)) {
            return false
        }
        if (!isValidEndingWindow({ startTime: outroChap.startTime, endTime: outroChap.endTime, source: "chapters" }, episodeDuration)) {
            return false
        }
    }
    return true
}

export async function getAniSkipTimes({
    malId,
    mediaId,
    episodeNumber,
    episodeDuration,
    chapters,
    onLocalData,
}: {
    malId?: number | null
    mediaId?: number | null
    episodeNumber: number
    episodeDuration?: number
    chapters?: readonly Chapter[]
    onLocalData?: (local: AniSkipTimes) => void
}): Promise<AniSkipTimes> {
    if ((!malId && !mediaId) || !episodeNumber) {
        return { hasSkipTimes: false }
    }

    let localFallback: AniSkipTimes | null = null
    let trustedLocal = false

    // 1. Try local KameHouse server database first
    try {
        const localData = await buildApiQuery<LocalSkipTimeResponse, { mediaId?: number; malId?: number; episodeNumber: number }>({
            endpoint: API_ENDPOINTS.MEDIASTREAM.GetEpisodeSkipTimes.endpoint,
            method: API_ENDPOINTS.MEDIASTREAM.GetEpisodeSkipTimes.methods[0],
            params: {
                mediaId: mediaId || undefined,
                malId: malId || undefined,
                episodeNumber,
            }
        })

        if (localData) {
            const op = localData.opStart > 0 || localData.opEnd > 0 ? {
                startTime: localData.opStart,
                endTime: localData.opEnd,
            } : undefined

            let ed: AniSkipInterval | undefined = undefined
            if (localData.edOffset > 0) {
                const edEndTime = (localData.edEnd && localData.edEnd > 0) ? localData.edEnd : (episodeDuration ?? 0)
                ed = {
                    startTime: localData.edOffset,
                    endTime: edEndTime,
                }
            }

            const localRecap = (localData.recapEnd ?? 0) > (localData.recapStart ?? 0) && (localData.recapEnd ?? 0) > 0
                ? { startTime: localData.recapStart ?? 0, endTime: localData.recapEnd ?? 0 }
                : undefined

            const localPreview = (localData.previewEnd ?? 0) > (localData.previewStart ?? 0) && (localData.previewEnd ?? 0) > 0
                ? { startTime: localData.previewStart ?? 0, endTime: localData.previewEnd ?? 0 }
                : undefined

            if (op || ed || localRecap || localPreview) {
                // Un `dialogue_gap` de subtítulos con baja confianza (ej. 0.55) no se considera
                // medición fiable: degradarlo a "heuristic" impide auto-skip y evita envenenar
                // `seriesSkipTimes`, permitiendo que AniSkip o capítulos reales lo reemplacen.
                const isLowConfidenceSubtitle =
                    localData.source === "subtitle" &&
                    (localData.confidence ?? 0) < SUBTITLE_MIN_TRUSTED_CONFIDENCE
                const effectiveSource = isLowConfidenceSubtitle ? "heuristic" : localData.source

                const times: AniSkipTimes = {
                    op,
                    ed,
                    ...(localRecap ? { recap: localRecap, recapSource: effectiveSource } : {}),
                    ...(localPreview ? { preview: localPreview, previewSource: effectiveSource } : {}),
                    opSource: effectiveSource,
                    edSource: effectiveSource,
                    hasSkipTimes: true,
                }
                
                // Consultar AniSkip también con tiempos locales para completar mitades o resumen.
                // No tratar "heuristic", "propagated" ni copias previas de "aniskip" como fuente
                // medida sobre el archivo: así una consulta con duración real puede re-normalizar.
                localFallback = times
                trustedLocal =
                    !isLowConfidenceSubtitle &&
                    effectiveSource !== "heuristic" &&
                    effectiveSource !== "propagated" &&
                    effectiveSource !== "aniskip" &&
                    (localData.confidence ?? 0) > 0
            }
        }
    } catch (e) {
        console.warn("Failed to check local skip times:", e)
    }

    if (localFallback) {
        onLocalData?.(localFallback)
        if (trustedLocal && localFallback.op && localFallback.ed && localFallback.recap) {
            return localFallback
        }
    }

    // 2. Fallback to AniSkip API
    let activeMalId = malId;

    if (!activeMalId && mediaId) {
        try {
            const res = await buildApiQuery<{ malId?: number }, { mediaId: number }>({
                endpoint: API_ENDPOINTS.MEDIASTREAM.ResolveMAL.endpoint,
                method: "GET",
                params: { mediaId: mediaId },
            })
            if (res?.malId) {
                activeMalId = res.malId
            }
        } catch {
            // Expected for media without a MAL mapping (e.g. pure TMDB/library entries);
            // skip-times gracefully fall back to heuristics.
        }
    }

    if (!activeMalId) {
        return localFallback || { hasSkipTimes: false }
    }

    let data: AniSkipResponse
    try {
        data = await fetchAniSkipTimes(activeMalId, episodeNumber)
    } catch (error) {
        if (localFallback) return localFallback
        throw error
    }

    if (!data.found || !data.results?.length) {
        return localFallback || { hasSkipTimes: false }
    }

    const opResults = data.results.filter(r => r.skipType === "op" || r.skipType === "mixed-op")
    const edResults = data.results.filter(r => r.skipType === "ed" || r.skipType === "mixed-ed")
    const recapResults = data.results.filter(r => r.skipType === "recap" &&
        Number.isFinite(r.interval.startTime) && Number.isFinite(r.interval.endTime) &&
        r.interval.startTime >= 0 && r.interval.endTime > r.interval.startTime &&
        (!episodeDuration || r.interval.endTime <= episodeDuration))
    const recap = recapResults.length > 0
        ? recapResults.reduce((prev, curr) => (curr.votes || 0) > (prev.votes || 0) ? curr : prev).interval
        : undefined

    // D6: Ranking por votos
    const bestOp = opResults.length > 0 ? opResults.reduce((prev, curr) => (curr.votes || 0) > (prev.votes || 0) ? curr : prev) : undefined
    const bestEd = edResults.length > 0 ? edResults.reduce((prev, curr) => (curr.votes || 0) > (prev.votes || 0) ? curr : prev) : undefined

    let op = bestOp?.interval
    let ed = bestEd?.interval
    const hasKnownDuration = Boolean(episodeDuration && episodeDuration > 0)

    // D1: Normalización de OP y ED (usando episodeDuration local vs episodeLength de AniSkip)
    if (hasKnownDuration && episodeDuration) {
        if (op && bestOp?.episodeLength) {
            op = normalizeInterval(op, bestOp.episodeLength, episodeDuration, "start")
        }
        if (ed && bestEd?.episodeLength) {
            ed = normalizeInterval(ed, bestEd.episodeLength, episodeDuration, "end")
        }
        if (ed) {
            const validationEnd = ed.endTime > ed.startTime && ed.endTime <= ed.startTime + 10
                ? episodeDuration
                : ed.endTime
            if (!isValidEndingWindow({ startTime: ed.startTime, endTime: validationEnd, source: "aniskip" }, episodeDuration)) {
                ed = undefined
            }
        }
    }

    const finalOp = (trustedLocal && localFallback?.op) ? localFallback.op : (op ?? localFallback?.op)
    const finalEd = (trustedLocal && localFallback?.ed) ? localFallback.ed : (ed ?? localFallback?.ed)
    const finalRecap = (trustedLocal && localFallback?.recap) ? localFallback.recap : (localFallback?.recap ?? recap)
    const finalPreview = localFallback?.preview
    const finalOpSource = (trustedLocal && localFallback?.op) ? localFallback.opSource : (op ? "aniskip" : localFallback?.opSource)
    const finalEdSource = (trustedLocal && localFallback?.ed) ? localFallback.edSource : (ed ? "aniskip" : localFallback?.edSource)
    const finalRecapSource = (trustedLocal && localFallback?.recap) ? localFallback.recapSource : (localFallback?.recap ? localFallback.recapSource : (recap ? "aniskip" : undefined))
    const finalPreviewSource = localFallback?.previewSource
    const finalEdEpisodeLength = (trustedLocal && localFallback?.ed)
        ? undefined
        : (ed && !hasKnownDuration ? bestEd?.episodeLength : undefined)

    // 3. Cache AniSkip times on our local server as an isolated side-effect
    // Incluye registros locales parciales no protegidos (ej. subtitle/fpcross con solo OP o solo ED)
    // para completar la mitad faltante. No sobreescribe fuentes protegidas ("manual", "animethemes")
    // y persiste con source="aniskip" para no etiquetar como "subtitle"/"fpcross" marcas comunitarias
    // y permitir que AnimeThemes reemplace la fila en el backend.
    const localSource = localFallback?.opSource ?? localFallback?.edSource
    const isProtectedLocal = localSource === "manual" || localSource === "animethemes"
    const canFillMissingHalf =
        trustedLocal &&
        !isProtectedLocal &&
        ((!!op && !localFallback?.op) || (!!ed && !localFallback?.ed))

    const hasEmbeddedOpEdChapters = chaptersCoverOpAndEd(chapters, episodeDuration)

    if (hasKnownDuration && !hasEmbeddedOpEdChapters && ((!trustedLocal && (op || ed || recap)) || canFillMissingHalf)) {
        const confidence = Math.max(bestOp?.votes || 0, bestEd?.votes || 0, 1)
        fireAndForgetCacheAniSkipTimes({
            mediaId,
            malId: activeMalId,
            episodeNumber,
            op: finalOp,
            ed: finalEd,
            recap: finalRecap,
            preview: finalPreview,
            source: "aniskip",
            episodeDuration,
            confidence,
        })
    }

    return {
        op: finalOp,
        ed: finalEd,
        recap: finalRecap,
        ...(finalPreview ? { preview: finalPreview, previewSource: finalPreviewSource } : {}),
        ...(finalRecapSource ? { recapSource: finalRecapSource } : {}),
        opSource: finalOpSource,
        edSource: finalEdSource,
        edEpisodeLength: finalEdEpisodeLength,
        hasSkipTimes: !!(finalOp || finalEd || finalRecap || finalPreview),
    }
}

export function useAniSkipTimes({
    malId,
    episodeNumber,
    episodeDuration,
    enabled = true,
    mediaId,
    chapters,
}: UseAniSkipTimesOptions) {
    const queryKey = aniskipQueryKeys.times(malId, mediaId, episodeNumber)
    const queryKeyStr = JSON.stringify(queryKey)
    const [localPreview, setLocalPreview] = useState<{ key: string; data: AniSkipTimes } | null>(null)

    const query = useQuery<AniSkipTimes>({
        // NOTE: episodeDuration is intentionally NOT part of the query key.
        // Including it causes the key to change as the video metadata loads
        // (duration goes 0 → real value), which discards the previous result
        // and re-triggers loading. The duration is passed to the fetcher as a
        // hint but the API response is independent of it.
        queryKey,
        queryFn: () => {
            if (episodeNumber == null) throw new Error("episodeNumber requerido para AniSkip")
            return getAniSkipTimes({
                malId,
                mediaId,
                episodeNumber,
                episodeDuration,
                chapters,
                onLocalData: (local) => {
                    setLocalPreview({ key: queryKeyStr, data: local })
                },
            })
        },
        enabled: enabled && !!(malId || mediaId) && !!episodeNumber,
        staleTime: 1000 * 60 * 60 * 24, // Cache for 24h
        retry: 1,
        refetchOnWindowFocus: false,
    })

    return {
        ...query,
        data: query.data ?? (localPreview?.key === queryKeyStr ? localPreview.data : undefined),
    }
}
