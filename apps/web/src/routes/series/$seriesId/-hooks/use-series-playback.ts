import React, { useState, useCallback, useMemo } from "react"
import { toast } from "sonner"
import { useQueryClient } from "@tanstack/react-query"
import { useShallow } from "zustand/react/shallow"
import { usePreloadMediastreamMediaContainer } from "@/api/hooks/mediastream.hooks"
import type { Anime_Entry, Anime_Episode, Anime_LocalFile, Mediastream_StreamType, Continuity_WatchHistoryItemResponse } from "@/api/generated/types"
import { requestPlaybackFullscreen } from "@/components/video/playback-fullscreen"
import { isMovieFormat } from "@/components/video/skip-windows"
import { useQueueStore, type PlaylistItem } from "@/lib/store"
import { queryKeys } from "@/lib/query-keys"
import { useGetSettings } from "@/api/hooks/settings.hooks"
import { useGetAnimeEntrySource } from "@/api/hooks/anime_entries.hooks"
import { describeMissingSources } from "./missing-sources"
import {
    type PlayCandidate,
    candidatePath,
    episodeNumberOf,
    fileEpisodeNumber,
    findEpisodeByNumber,
    findEpisodeForLocalFile,
    findNextPlayableEpisode,
    getResumeTimeForEpisode,
    resolveEpisodeTitle,
    resolveLocalFileForEpisode,
    selectDefaultTarget,
    selectTargetByNumber,
} from "./series-playback.helpers"

// ─── Types ────────────────────────────────────────────────────────────────────

interface PlayTarget {
    path: string
    streamType: Mediastream_StreamType
    episodeLabel: string
    episodeNumber: number
    malId?: number | null
    isFiller?: boolean
    /** Segundo guardado en continuity o timestamp de momento: el reproductor arranca desde ahí. */
    startTime?: number
    /** Incrementa en repeat-one para reiniciar sin desmontar el reproductor. */
    replayNonce?: number
    momentKey?: string
    momentTitle?: string
}

/** Subconjunto de opciones de TanStack Router que usa este hook. */
interface SeriesNavigateOptions {
    to: string
    params?: Record<string, string>
    search?: Record<string, string | number | boolean>
    replace?: boolean
}
type NavigateFn = (opts: SeriesNavigateOptions) => void

interface UseSeriesPlaybackInput {
    entry: Anime_Entry | undefined | null
    computedEpisodes: Anime_Episode[]
    seriesId: string
    navigate: NavigateFn
    nextSeriesTarget: { seriesId: string; label: string } | null
    continuityData: Continuity_WatchHistoryItemResponse | undefined | null
    refetchContinuity: () => void
    autoplayEp: string | undefined
    initialTime?: string | number
    momentKey?: string
    momentTitle?: string
    setSearchParams: (updates: Partial<Record<string, string>>, options?: { replace?: boolean }) => void
}

// ─── Preload ──────────────────────────────────────────────────────────────────

/**
 * Calienta un path en el servidor una sola vez por serie (el preload es
 * idempotente, pero así no se dispara la mutación en cada hover/re-render).
 */
function usePreloadPath(seriesId: string) {
    const { mutate: preloadStream } = usePreloadMediastreamMediaContainer()
    const preloadedPathsRef = React.useRef<Set<string>>(new Set())
    // Limpiar al cambiar de serie: evita falsos "ya precargado" y acumulación en memoria.
    React.useEffect(() => {
        preloadedPathsRef.current.clear()
    }, [seriesId])
    return useCallback(
        (path: string | undefined | null) => {
            if (!path || preloadedPathsRef.current.has(path)) return
            preloadedPathsRef.current.add(path)
            preloadStream({ path, streamType: "direct", audioStreamIndex: 0, preferredAudioLang: "" })
        },
        [preloadStream]
    )
}

type QueueAdvance =
    | { kind: "none" }
    | { kind: "repeat-one"; index: number; item: PlaylistItem }
    | { kind: "item"; index: number; item: PlaylistItem }
    | { kind: "end" }

function matchesActivePlayTarget(
    item: PlaylistItem | undefined,
    mediaId: number | undefined,
    target: PlayTarget | null,
): boolean {
    if (!item || !target) return false
    if (mediaId != null && item.mediaId !== mediaId) return false
    if (item.episodeNumber != null) return item.episodeNumber === target.episodeNumber
    return item.playableUrl === target.path
}

function synthesizeQueueEpisode(item: PlaylistItem): Anime_Episode {
    return {
        episodeNumber: item.episodeNumber ?? 1,
        absoluteEpisodeNumber: item.episodeNumber ?? 1,
        titleSpanish: item.subtitle ? `${item.title} · ${item.subtitle}` : item.title,
        episodeMetadata: item.thumbnail ? { image: item.thumbnail } : undefined,
    } as Anime_Episode
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useSeriesPlayback({
    entry,
    computedEpisodes,
    seriesId,
    navigate,
    nextSeriesTarget,
    continuityData,
    refetchContinuity,
    autoplayEp,
    initialTime,
    momentKey,
    momentTitle,
    setSearchParams,
}: UseSeriesPlaybackInput) {
    const queryClient = useQueryClient()
    const [playTargetState, setPlayTarget] = useState<PlayTarget | null>(null)
    const {
        playlistQueue,
        currentQueueIndex,
        queueRepeatMode,
        activeQueuePlayItem,
    } = useQueueStore(
        useShallow((s) => ({
            playlistQueue: s.playlistQueue,
            currentQueueIndex: s.currentQueueIndex,
            queueRepeatMode: s.queueRepeatMode,
            activeQueuePlayItem: s.activeQueuePlayItem,
        }))
    )
    // Si el reproductor global de Mi Lista toma el control (desde PlayerQueueSidebar,
    // GlobalQueueSidebar o Sorpréndeme), cedemos de inmediato el de la ficha para evitar dos players.
    const playTarget = activeQueuePlayItem !== null ? null : playTargetState
    const isPlayerOpenRef = React.useRef(false)
    React.useLayoutEffect(() => {
        isPlayerOpenRef.current = playTarget !== null
    }, [playTarget])
    React.useEffect(() => {
        return useQueueStore.subscribe(
            (s) => s.activeQueuePlayItem,
            (active) => {
                if (active !== null) {
                    setPlayTarget(null)
                }
            }
        )
    }, [])
    const { data: sourceInfo } = useGetAnimeEntrySource(entry?.mediaId)

    // El toggle de Ajustes manda: con continuidad OFF no se resume nada.
    const { data: serverSettings } = useGetSettings()
    const continuityItem =
        (serverSettings?.library?.enableWatchContinuity ?? true)
            ? continuityData?.item
            : undefined

    const preloadPath = usePreloadPath(seriesId)
    const entryMediaId = entry?.mediaId
    const localFiles = entry?.localFiles
    const tmdbId = entry?.media?.tmdbId
    const malId = entry?.media?.idMal ?? null

    // ── Abrir el reproductor ──────────────────────────────────────────────────
    const openPlayer = useCallback(
        (
            path: string,
            episodeNumber: number,
            episodeLabel: string,
            isFiller: boolean,
            overrideStartTime?: number,
            momentMeta?: { momentKey?: string; momentTitle?: string },
            replayNonce = 0
        ) => {
            if (useQueueStore.getState().activeQueuePlayItem !== null) {
                return
            }
            const nextTarget: PlayTarget = {
                path,
                streamType: "direct" as Mediastream_StreamType,
                episodeLabel,
                episodeNumber,
                malId,
                isFiller,
                startTime: overrideStartTime !== undefined
                    ? overrideStartTime
                    : getResumeTimeForEpisode(continuityItem, episodeNumber),
                replayNonce,
                momentKey: momentMeta?.momentKey,
                momentTitle: momentMeta?.momentTitle,
            }
            if (isPlayerOpenRef.current) {
                // El reproductor ya está abierto: cambiar de episodio en el lugar sin View Transition
                // para que la cortina cinematográfica gobierne el fundido sin parpadear la ficha detrás.
                setPlayTarget(nextTarget)
            } else {
                // Sin View Transition: entrar a pantalla completa cambia el tamaño del viewport y el navegador
                // la abortaba (corte seco). El fundido propio de VideoPlayer sí sobrevive al cambio de tamaño.
                requestPlaybackFullscreen()
                setPlayTarget(nextTarget)
            }
        },
        [malId, continuityItem]
    )

    const handlePlayEpisode = useCallback(
        (
            localFile: Anime_LocalFile,
            episode: Anime_Episode,
            overrideStartTime?: number,
            momentMeta?: { momentKey?: string; momentTitle?: string }
        ) => {
            if (!localFile.path) {
                toast.error("Archivo local no disponible.")
                return
            }
            openPlayer(
                localFile.path,
                episodeNumberOf(episode),
                resolveEpisodeTitle(episode, tmdbId),
                episode.episodeMetadata?.isFiller ?? false,
                overrideStartTime,
                momentMeta
            )
        },
        [openPlayer, tmdbId]
    )

    const handlePlayLocalFile = useCallback(
        (
            localFile: Anime_LocalFile,
            overrideStartTime?: number,
            momentMeta?: { momentKey?: string; momentTitle?: string }
        ) => {
            if (!localFile.path) {
                toast.error("Archivo no disponible.")
                return
            }
            const matchedEp = findEpisodeForLocalFile(computedEpisodes, localFile)
            const epNum = matchedEp ? episodeNumberOf(matchedEp) : (fileEpisodeNumber(localFile) || 1)
            openPlayer(
                localFile.path,
                epNum,
                localFile.name,
                matchedEp?.episodeMetadata?.isFiller ?? false,
                overrideStartTime,
                momentMeta
            )
        },
        [computedEpisodes, openPlayer]
    )

    const playCandidate = useCallback(
        (c: PlayCandidate) => {
            if (c.kind === "episode") handlePlayEpisode(c.lf, c.ep)
            else if (c.kind === "file") handlePlayLocalFile(c.file)
            else {
                // Sin fuentes: explicar por qué (local vacío, nube sin sincronizar o apagada) y llevar a Ajustes.
                const missing = describeMissingSources(sourceInfo)
                toast.info(missing.title, {
                    description: missing.message,
                    action: { label: "Ajustes", onClick: () => navigate({ to: "/settings" }) },
                })
            }
        },
        [handlePlayEpisode, handlePlayLocalFile, sourceInfo, navigate]
    )

    // ── Target por defecto ("Reproducir") ─────────────────────────────────────
    // Un solo selector alimenta el click y el preload: imposible que calienten
    // archivos distintos.
    const defaultTarget = useMemo(
        () => selectDefaultTarget(entry, computedEpisodes, continuityItem?.episodeNumber),
        [entry, computedEpisodes, continuityItem?.episodeNumber]
    )
    const defaultTargetPath = candidatePath(defaultTarget)

    const handlePlayDefault = useCallback(() => playCandidate(defaultTarget), [playCandidate, defaultTarget])

    // Warm the default target on page load so the first play is instant.
    React.useEffect(() => {
        if (defaultTargetPath) preloadPath(defaultTargetPath)
    }, [defaultTargetPath, preloadPath])

    const handlePlayByNumber = useCallback(
        (
            episodeNumber: number,
            overrideStartTime?: number,
            momentMeta?: { momentKey?: string; momentTitle?: string }
        ) => {
            const target = selectTargetByNumber(computedEpisodes, localFiles, episodeNumber)
            switch (target.kind) {
                case "episode":
                    if (target.skippedFrom != null) {
                        toast.info(`Episodio ${target.skippedFrom} no disponible. Saltando al episodio ${episodeNumberOf(target.ep)}.`)
                    }
                    handlePlayEpisode(target.lf, target.ep, overrideStartTime, momentMeta)
                    return
                case "file":
                    handlePlayLocalFile(target.file, overrideStartTime, momentMeta)
                    return
                case "missing-file":
                    toast.error("Archivo local no disponible para este episodio.")
                    return
                case "not-found":
                    toast.error("Episodio no encontrado en la base de datos.")
            }
        },
        [computedEpisodes, localFiles, handlePlayEpisode, handlePlayLocalFile]
    )

    // ── Marathon / next-episode logic ─────────────────────────────────────────

    // Salta a la primera entrega disponible de la siguiente serie de la línea
    // temporal (p.ej. terminar Dragon Ball → arrancar Dragon Ball Z ep 1).
    const continueToNextSeries = useCallback(() => {
        if (!nextSeriesTarget) return false
        toast.success(`Continuando con ${nextSeriesTarget.label}`)
        // Sin cerrar el reproductor ni abrir una view transition: al cambiar la
        // `key` de SeriesDetailClient, el cliente viejo (y su reproductor) se
        // desmonta en el mismo commit en que entra el nuevo con su fallback negro.
        // Cerrarlo antes dejaba asomar la ficha anterior mientras el loader esperaba.
        navigate({
            to: "/series/$seriesId",
            params: { seriesId: nextSeriesTarget.seriesId },
            search: { saga: "", subSaga: "", autoplay: "1" },
        })
        return true
    }, [nextSeriesTarget, navigate])

    // Única fuente de verdad para hasNextEpisode, el preload y el panel
    // "a continuación": solo avanza a episodios con archivo local.
    const seriesNextAvailable = useMemo(
        () => (playTarget ? findNextPlayableEpisode(computedEpisodes, localFiles, playTarget.episodeNumber) : null),
        [computedEpisodes, localFiles, playTarget]
    )

    // Vincula la reproducción de la serie con Mi Lista únicamente cuando el índice
    // activo de la cola corresponde al elemento que se está reproduciendo.
    const queueAdvance = useMemo<QueueAdvance>(() => {
        if (
            activeQueuePlayItem !== null ||
            currentQueueIndex < 0 ||
            currentQueueIndex >= playlistQueue.length ||
            !playTarget
        ) {
            return { kind: "none" }
        }
        const currentItem = playlistQueue[currentQueueIndex]
        if (!matchesActivePlayTarget(currentItem, entryMediaId, playTarget)) {
            return { kind: "none" }
        }
        if (queueRepeatMode === "one") {
            return { kind: "repeat-one", index: currentQueueIndex, item: currentItem }
        }
        if (currentQueueIndex + 1 < playlistQueue.length) {
            return { kind: "item", index: currentQueueIndex + 1, item: playlistQueue[currentQueueIndex + 1] }
        }
        if (queueRepeatMode === "all" && playlistQueue.length > 0) {
            return { kind: "item", index: 0, item: playlistQueue[0] }
        }
        return { kind: "end" }
    }, [activeQueuePlayItem, currentQueueIndex, playlistQueue, playTarget, entryMediaId, queueRepeatMode])

    const resolvedQueueNext = useMemo(() => {
        if (queueAdvance.kind === "none" || queueAdvance.kind === "end") return null
        const item = queueAdvance.item
        const sameSeries =
            entryMediaId != null &&
            item.mediaId === entryMediaId &&
            !isMovieFormat(item.mediaFormat)
        if (sameSeries && item.episodeNumber != null) {
            const ep = findEpisodeByNumber(computedEpisodes, item.episodeNumber)
            const lf = ep ? resolveLocalFileForEpisode(ep, localFiles) : undefined
            if (ep && lf) {
                return { ep, lf }
            }
        }
        return {
            ep: synthesizeQueueEpisode(item),
            lf: { path: item.playableUrl } as Anime_LocalFile,
        }
    }, [queueAdvance, entryMediaId, computedEpisodes, localFiles])

    const nextAvailable =
        queueAdvance.kind === "repeat-one" || queueAdvance.kind === "item"
            ? resolvedQueueNext
            : seriesNextAvailable

    // Hay siguiente si la cola tiene un elemento por delante, queda un episodio local
    // en la serie o el timeline encadena con otra serie.
    const hasNextEpisode =
        queueAdvance.kind === "repeat-one" ||
        queueAdvance.kind === "item" ||
        !!seriesNextAvailable ||
        !!nextSeriesTarget
    const nextEp = nextAvailable?.ep ?? null
    const nextLocalFile = nextAvailable?.lf ?? null

    const handleNextEpisode = useCallback(() => {
        if (queueAdvance.kind === "repeat-one" && playTarget) {
            openPlayer(
                playTarget.path,
                playTarget.episodeNumber,
                playTarget.episodeLabel,
                Boolean(playTarget.isFiller),
                0,
                undefined,
                (playTarget.replayNonce ?? 0) + 1,
            )
            return
        }
        if (queueAdvance.kind === "item") {
            const nextItem = queueAdvance.item
            const sameSeries =
                entryMediaId != null &&
                nextItem.mediaId === entryMediaId &&
                !isMovieFormat(nextItem.mediaFormat)
            if (sameSeries) {
                useQueueStore.getState().syncQueueIndex(queueAdvance.index)
                if (nextItem.episodeNumber != null) {
                    const ep = findEpisodeByNumber(computedEpisodes, nextItem.episodeNumber)
                    const lf = ep ? resolveLocalFileForEpisode(ep, localFiles) : undefined
                    if (ep && lf) {
                        handlePlayEpisode(lf, ep)
                        return
                    }
                }
                if (nextItem.playableUrl) {
                    openPlayer(
                        nextItem.playableUrl,
                        nextItem.episodeNumber ?? 1,
                        nextItem.subtitle || nextItem.title,
                        false,
                    )
                    return
                }
            }
            useQueueStore.getState().setCurrentQueueIndex(queueAdvance.index)
            setPlayTarget(null)
            return
        }
        if (queueAdvance.kind === "end") {
            useQueueStore.getState().clearQueue()
        }
        if (seriesNextAvailable) {
            handlePlayEpisode(seriesNextAvailable.lf, seriesNextAvailable.ep)
            return
        }
        if (continueToNextSeries()) return
        toast.info("Has llegado al final de la lista de episodios.")
        setPlayTarget(null)
    }, [
        queueAdvance,
        playTarget,
        openPlayer,
        entryMediaId,
        computedEpisodes,
        localFiles,
        handlePlayEpisode,
        seriesNextAvailable,
        continueToNextSeries,
    ])

    useSeriesAutoplay({
        seriesId,
        autoplayEp,
        initialTime,
        momentKey,
        momentTitle,
        computedEpisodes,
        handlePlayByNumber,
        setSearchParams,
    })

    // ── Player close callback ─────────────────────────────────────────────────
    const handlePlayerClose = useCallback(() => {
        setPlayTarget(null)
        refetchContinuity()
        queryClient.invalidateQueries({
            queryKey: queryKeys.series.entry(seriesId),
        })
    }, [refetchContinuity, queryClient, seriesId])

    return {
        playTarget,
        preloadPath,
        defaultTargetPath,
        nextEp,
        nextLocalFile,
        hasNextEpisode,
        handlePlayDefault,
        handlePlayByNumber,
        handleNextEpisode,
        handlePlayerClose,
    }
}

// ─── Autoplay between series ──────────────────────────────────────────────────
// Autoplay al llegar desde la continuación entre series o desde la cronología:
// reproduce el episodio indicado en la URL (?autoplay=N) una sola vez y limpia los flags.
function useSeriesAutoplay({
    seriesId,
    autoplayEp,
    initialTime,
    momentKey,
    momentTitle,
    computedEpisodes,
    handlePlayByNumber,
    setSearchParams,
}: {
    seriesId: string
    autoplayEp: string | undefined
    initialTime?: string | number
    momentKey?: string
    momentTitle?: string
    computedEpisodes: Anime_Episode[]
    handlePlayByNumber: (
        n: number,
        overrideStartTime?: number,
        momentMeta?: { momentKey?: string; momentTitle?: string }
    ) => void
    setSearchParams: (updates: Partial<Record<string, string>>, options?: { replace?: boolean }) => void
}) {
    const firedRef = React.useRef(false)
    React.useEffect(() => {
        firedRef.current = false
    }, [seriesId])
    React.useEffect(() => {
        if (!autoplayEp || firedRef.current) return
        if (computedEpisodes.length === 0) return
        firedRef.current = true
        const n = Number(autoplayEp)
        const tSec = initialTime != null && initialTime !== "" ? Number(initialTime) : undefined
        const parsedTime = tSec !== undefined && Number.isFinite(tSec) && tSec >= 0 ? tSec : undefined
        const momentMeta = momentKey ? { momentKey, momentTitle } : undefined
        // ?autoplay=abc se descarta sin toast de error.
        if (Number.isFinite(n)) handlePlayByNumber(n, parsedTime, momentMeta)
        setSearchParams({ autoplay: "", t: "", moment: "", momentTitle: "" }, { replace: true })
    }, [autoplayEp, initialTime, momentKey, momentTitle, computedEpisodes, handlePlayByNumber, setSearchParams])
}
