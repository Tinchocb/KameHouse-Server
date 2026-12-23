import React from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { Continuity_WatchHistory, Continuity_WatchHistoryItem } from "@/api/generated/types"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { useGetLibraryCollection } from "@/api/hooks/anime_collection.hooks"
import { useGetAnimeEntry } from "@/api/hooks/anime_entries.hooks"
import { useGetContinuityWatchHistoryItem } from "@/api/hooks/continuity.hooks"
import { getLocalProgress, mergeWithLocalProgress } from "@/api/hooks/continuity-local"
import { usePreloadMediastreamMediaContainer } from "@/api/hooks/mediastream.hooks"
import { useGetSettings } from "@/api/hooks/settings.hooks"
import { getPrewarmedVideoPlayer } from "@/components/video/prewarm"
import type { VideoPlayerProps } from "@/components/video/player"
import { isMovieFormat } from "@/components/video/skip-windows"
import { getSafeCollectionEntries } from "@/lib/helpers/collection"
import { startViewTransition } from "@/lib/helpers/transitions"
import { continuityQueryKeys } from "@/lib/query-keys"
import {
    buildQueueMediaIdRemap,
    reconcilePlaylistItem,
    useQueueStore,
    type PlaylistItem,
} from "@/lib/stores/queue-store"
import {
    episodeNumberOf,
    getResumeTimeForEpisode,
    resolveEpisodeTitle,
    selectTargetByNumber,
} from "@/routes/series/$seriesId/-hooks/series-playback.helpers"
import { resolveQueueNavigation, type QueueRepeatMode } from "./queue-navigation"

const LazyVideoPlayer = React.lazy(() =>
    import("@/components/video/player").then((m) => ({ default: m.VideoPlayer }))
)

function QueueVideoPlayer(props: VideoPlayerProps) {
    return React.createElement(getPrewarmedVideoPlayer() ?? LazyVideoPlayer, props)
}

const MAX_PRELOADED_PATHS = 32

function rememberBoundedPath(set: Set<string>, path: string): void {
    if (set.has(path)) {
        set.delete(path)
    }
    set.add(path)
    while (set.size > MAX_PRELOADED_PATHS) {
        const oldest = set.values().next().value
        if (oldest === undefined) break
        set.delete(oldest)
    }
}

function makeItemIdentity(item: PlaylistItem): string {
    return `${item.mediaId}_${item.episodeNumber ?? ""}_${item.playableUrl}`
}

export function ActiveQueuePlayer({
    activeQueuePlayItem,
    playlistQueue,
    currentQueueIndex,
    queueRepeatMode,
}: {
    activeQueuePlayItem: PlaylistItem
    playlistQueue: PlaylistItem[]
    currentQueueIndex: number
    queueRepeatMode: QueueRepeatMode
}) {
    const queryClient = useQueryClient()
    const { data: libraryCollection, isLoading: isLibraryCollectionLoading } = useGetLibraryCollection({
        enabled: activeQueuePlayItem.mediaId > 0,
        muteError: true,
    })
    const isAwaitingMediaIdReconciliation =
        activeQueuePlayItem.mediaId > 0 &&
        libraryCollection === undefined &&
        Boolean(isLibraryCollectionLoading)
    const collectionEntries = React.useMemo(
        () => getSafeCollectionEntries(libraryCollection),
        [libraryCollection],
    )
    const mediaIdRemap = React.useMemo(
        () => buildQueueMediaIdRemap(collectionEntries),
        [collectionEntries],
    )
    const effectivePlayItem = React.useMemo(
        () => reconcilePlaylistItem(activeQueuePlayItem, mediaIdRemap),
        [activeQueuePlayItem, mediaIdRemap],
    )

    React.useEffect(() => {
        if (mediaIdRemap.size > 0) {
            useQueueStore.getState().reconcileMediaIds(collectionEntries)
        }
    }, [collectionEntries, mediaIdRemap, activeQueuePlayItem, playlistQueue])

    const activeItemIdentity = makeItemIdentity(effectivePlayItem)
    const [prevItemIdentity, setPrevItemIdentity] = React.useState(activeItemIdentity)
    const [replayNonce, setReplayNonce] = React.useState(0)
    if (activeItemIdentity !== prevItemIdentity) {
        setPrevItemIdentity(activeItemIdentity)
        setReplayNonce(0)
    }

    const isReplayingCurrentItem = replayNonce > 0
    const activeReplayNonce = replayNonce

    const activeMediaId = !isAwaitingMediaIdReconciliation && effectivePlayItem.mediaId > 0
        ? effectivePlayItem.mediaId
        : 0
    const effectiveEpisodeNumber = effectivePlayItem.episodeNumber ?? (effectivePlayItem.mediaId > 0 ? 1 : undefined)

    const { data: serverSettings } = useGetSettings()
    const continuityEnabled = serverSettings?.library?.enableWatchContinuity ?? true

    const continuityQuery = useGetContinuityWatchHistoryItem(
        continuityEnabled && activeMediaId > 0 ? activeMediaId : 0,
    )
    const { data: activeEntry } = useGetAnimeEntry(activeMediaId > 0 ? String(activeMediaId) : null)

    const { mutate: preloadStream } = usePreloadMediastreamMediaContainer()
    const preloadedPathsRef = React.useRef<Set<string>>(new Set())
    const inFlightPreloadPathsRef = React.useRef<Set<string>>(new Set())
    const playedMediaIdsRef = React.useRef<Set<number>>(new Set())

    React.useEffect(() => {
        if (activeMediaId > 0) {
            playedMediaIdsRef.current.add(activeMediaId)
        }
    }, [activeMediaId])

    const invalidatePlayedQueries = React.useCallback(() => {
        const ids = Array.from(playedMediaIdsRef.current)
        if (ids.length === 0) return
        void queryClient.invalidateQueries({ queryKey: continuityQueryKeys.history() })
        for (const id of ids) {
            void queryClient.invalidateQueries({ queryKey: continuityQueryKeys.item(id) })
            void queryClient.invalidateQueries({
                queryKey: [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key, String(id)],
            })
        }
    }, [queryClient])

    const cachedHistoryItem: Continuity_WatchHistoryItem | undefined = React.useMemo(() => {
        if (!continuityEnabled || activeMediaId <= 0) return undefined
        const history = queryClient.getQueryData<Continuity_WatchHistory>(continuityQueryKeys.history())
        const serverItem = history?.[activeMediaId] ?? null
        const merged = mergeWithLocalProgress(
            serverItem ? { item: serverItem, found: true } : undefined,
            getLocalProgress(activeMediaId),
        )
        return merged?.item ?? undefined
    }, [continuityEnabled, activeMediaId, queryClient])

    const resolvedContinuityItem = continuityQuery.data !== undefined
        ? (continuityQuery.data.item ?? undefined)
        : cachedHistoryItem

    const initialProgressSeconds = React.useMemo(() => {
        if (isReplayingCurrentItem) return 0
        if (!continuityEnabled || activeMediaId <= 0 || effectiveEpisodeNumber == null) return undefined
        return getResumeTimeForEpisode(resolvedContinuityItem, effectiveEpisodeNumber)
    }, [isReplayingCurrentItem, continuityEnabled, activeMediaId, effectiveEpisodeNumber, resolvedContinuityItem])

    const isInitialProgressPending = Boolean(
        continuityEnabled &&
        !isReplayingCurrentItem &&
        (
            (isAwaitingMediaIdReconciliation && activeQueuePlayItem.mediaId > 0) ||
            (activeMediaId > 0 && !resolvedContinuityItem && continuityQuery.isPending)
        ),
    )

    const nav = React.useMemo(
        () => resolveQueueNavigation(effectivePlayItem, playlistQueue, currentQueueIndex, queueRepeatMode),
        [effectivePlayItem, playlistQueue, currentQueueIndex, queueRepeatMode],
    )

    const effectiveTitle =
        effectivePlayItem.title ||
        activeEntry?.media?.titleSpanish ||
        activeEntry?.media?.titleRomaji ||
        activeEntry?.media?.titleEnglish ||
        "Reproduciendo"
    const effectiveMalId = isAwaitingMediaIdReconciliation
        ? null
        : (
            (effectivePlayItem.malId != null && effectivePlayItem.malId > 0 ? effectivePlayItem.malId : null) ??
            (activeEntry?.media?.idMal ?? null)
        )
    const effectiveMediaFormat = effectivePlayItem.mediaFormat ?? activeEntry?.media?.format ?? null

    const nextItem = React.useMemo(
        () => (nav.nextItem ? reconcilePlaylistItem(nav.nextItem, mediaIdRemap) : null),
        [nav.nextItem, mediaIdRemap],
    )
    const nextMediaId = !isAwaitingMediaIdReconciliation && nextItem && nextItem.mediaId > 0
        ? nextItem.mediaId
        : undefined
    const nextMalId = !isAwaitingMediaIdReconciliation && nextItem
        ? (nextItem.malId != null && nextItem.malId > 0
            ? nextItem.malId
            : (nextItem.mediaId === activeMediaId ? effectiveMalId : nextItem.malId))
        : undefined
    const nextMediaFormat = nextItem
        ? (nextItem.mediaFormat ?? (nextItem.mediaId === activeMediaId ? effectiveMediaFormat : undefined))
        : undefined
    const nextEpisodeNumber = nextItem
        ? (nextItem.episodeNumber ?? (nextItem.mediaId > 0 ? 1 : undefined))
        : undefined

    const preloadPath = React.useCallback(
        (path: string | undefined | null) => {
            if (!path || preloadedPathsRef.current.has(path) || inFlightPreloadPathsRef.current.has(path)) return
            inFlightPreloadPathsRef.current.add(path)
            preloadStream(
                { path, streamType: "direct", audioStreamIndex: 0, preferredAudioLang: "" },
                {
                    onSuccess: () => {
                        inFlightPreloadPathsRef.current.delete(path)
                        rememberBoundedPath(preloadedPathsRef.current, path)
                    },
                    onError: () => {
                        inFlightPreloadPathsRef.current.delete(path)
                    },
                },
            )
        },
        [preloadStream],
    )

    const nextPlayableUrl = nextItem?.playableUrl
    React.useEffect(() => {
        preloadPath(effectivePlayItem.playableUrl)
        if (nextPlayableUrl && nextPlayableUrl !== effectivePlayItem.playableUrl) {
            preloadPath(nextPlayableUrl)
        }
    }, [effectivePlayItem.playableUrl, nextPlayableUrl, preloadPath])

    const playerEpisodes = React.useMemo(() => {
        if (isMovieFormat(effectiveMediaFormat) || !activeEntry?.episodes?.length) return undefined
        const tmdbId = activeEntry.media?.tmdbId
        return activeEntry.episodes.map((ep) => ({
            title: resolveEpisodeTitle(ep, tmdbId),
            episodeNumber: ep.episodeNumber,
            absoluteEpisodeNumber: ep.absoluteEpisodeNumber,
            thumbnail: ep.episodeMetadata?.image || activeEntry.media?.bannerImage || activeEntry.media?.posterImage,
            watched: ep.watched,
        }))
    }, [effectiveMediaFormat, activeEntry])

    const handleSelectEpisode = React.useCallback(
        (episodeNumber: number) => {
            if (activeMediaId <= 0) return
            const store = useQueueStore.getState()
            const queuedIdx = store.playlistQueue.findIndex(
                (it) =>
                    it.mediaId === activeMediaId &&
                    it.episodeNumber === episodeNumber &&
                    !isMovieFormat(it.mediaFormat),
            )
            if (queuedIdx >= 0) {
                store.setCurrentQueueIndex(queuedIdx)
                return
            }
            if (!activeEntry?.episodes) return
            const target = selectTargetByNumber(activeEntry.episodes, activeEntry.localFiles, episodeNumber)
            if (target.kind === "episode" && target.lf.path) {
                const epNum = episodeNumberOf(target.ep)
                store.setActiveQueuePlayItem({
                    id: target.lf.path,
                    title: effectiveTitle,
                    subtitle: resolveEpisodeTitle(target.ep, activeEntry.media?.tmdbId),
                    playableUrl: target.lf.path,
                    thumbnail:
                        target.ep.episodeMetadata?.image ||
                        activeEntry.media?.bannerImage ||
                        activeEntry.media?.posterImage ||
                        activeQueuePlayItem.thumbnail,
                    mediaId: activeMediaId,
                    episodeNumber: epNum,
                    malId: effectiveMalId,
                    mediaFormat: effectiveMediaFormat,
                })
            } else if (target.kind === "file" && target.file.path) {
                store.setActiveQueuePlayItem({
                    id: target.file.path,
                    title: effectiveTitle,
                    subtitle: target.file.name || `Episodio ${episodeNumber}`,
                    playableUrl: target.file.path,
                    thumbnail: activeQueuePlayItem.thumbnail,
                    mediaId: activeMediaId,
                    episodeNumber,
                    malId: effectiveMalId,
                    mediaFormat: effectiveMediaFormat,
                })
            }
        },
        [
            activeMediaId,
            activeEntry,
            activeQueuePlayItem.thumbnail,
            effectiveTitle,
            effectiveMalId,
            effectiveMediaFormat,
        ],
    )

    const handleNextEpisode = React.useCallback(() => {
        const {
            playlistQueue: q,
            currentQueueIndex: idx,
            queueRepeatMode: mode,
            setCurrentQueueIndex: setIdx,
            setActiveQueuePlayItem: setActive,
        } = useQueueStore.getState()

        if (mode === "one") {
            setReplayNonce((n) => n + 1)
            return
        }

        if (idx >= 0 && idx < q.length) {
            const nextIdx = idx + 1
            if (nextIdx < q.length) {
                setIdx(nextIdx)
                return
            }
            if (mode === "all" && q.length > 0) {
                setIdx(0)
                return
            }
        }

        invalidatePlayedQueries()
        setActive(null)
    }, [invalidatePlayedQueries])

    const handlePreviousEpisode = React.useCallback(() => {
        useQueueStore.getState().playPrevious()
    }, [])

    const handleClose = React.useCallback(() => {
        invalidatePlayedQueries()
        startViewTransition(() => {
            useQueueStore.getState().setActiveQueuePlayItem(null)
        })
    }, [invalidatePlayedQueries])

    return (
        <React.Suspense fallback={null}>
            {/* Mantener VideoPlayer montado entre episodios/películas de Mi Lista para conservar fullscreen y la cortina de transición. */}
            <QueueVideoPlayer
                streamUrl={effectivePlayItem.playableUrl}
                streamType="direct"
                title={effectiveTitle}
                episodeLabel={effectivePlayItem.subtitle}
                episodeNumber={effectiveEpisodeNumber}
                initialProgressSeconds={initialProgressSeconds}
                isInitialProgressPending={isInitialProgressPending}
                mediaId={activeMediaId > 0 ? activeMediaId : undefined}
                malId={effectiveMalId}
                mediaFormat={effectiveMediaFormat}
                nextStreamUrl={nextItem?.playableUrl}
                nextEpisodeTitle={nextItem?.subtitle || nextItem?.title}
                nextEpisodeNumber={nextEpisodeNumber}
                nextEpisodeImage={nextItem?.thumbnail}
                nextMediaId={nextMediaId}
                nextMalId={nextMalId}
                nextMediaFormat={nextMediaFormat}
                replayNonce={activeReplayNonce}
                hasNextEpisode={nav.hasNext}
                onNextEpisode={handleNextEpisode}
                hasPreviousEpisode={nav.hasPrevious}
                onPreviousEpisode={handlePreviousEpisode}
                episodes={playerEpisodes}
                onSelectEpisode={playerEpisodes ? handleSelectEpisode : undefined}
                onClose={handleClose}
            />
        </React.Suspense>
    )
}

export default ActiveQueuePlayer
