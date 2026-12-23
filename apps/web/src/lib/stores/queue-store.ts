import { create } from "zustand"
import { persist } from "zustand/middleware"
import { subscribeWithSelector } from "zustand/middleware"
import { devtools } from "zustand/middleware"
import { requestPlaybackFullscreen } from "@/components/video/playback-fullscreen"

export interface PlaylistItem {
    id: string | number
    title: string
    subtitle?: string
    playableUrl: string
    thumbnail?: string
    fallbackThumbnail?: string
    mediaId: number
    episodeNumber?: number
    malId?: number | null
    mediaFormat?: string | null
}

type QueueRepeatMode = "off" | "all" | "one"

const VALID_REPEAT_MODES = new Set<QueueRepeatMode>(["off", "all", "one"])

type QueueIdentity = Pick<PlaylistItem, "id" | "mediaId" | "episodeNumber" | "playableUrl" | "mediaFormat">

export interface QueueReconciliationEntry {
    mediaId?: number | null
    media?: {
        id?: number | null
        idMal?: number | null
        myanimelistId?: number | null
        format?: string | null
    } | null
}

export interface QueueMediaIdRemap {
    mediaId: number
    malId: number | null
    mediaFormat: string | null
}

function toPositiveInt(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null
}

/**
 * Construye un mapa seguro `internalDbPk -> { mediaId público, malId, mediaFormat }` a partir de la
 * colección de biblioteca. Solo incluye PKs internos que:
 * 1) NO coinciden con ningún `entry.mediaId` público válido en la colección (evita colisiones), y
 * 2) mapean de forma única a un solo `entry.mediaId` público.
 */
export function buildQueueMediaIdRemap(
    entries: readonly (QueueReconciliationEntry | null | undefined)[],
): Map<number, QueueMediaIdRemap> {
    const validPublicIds = new Set<number>()
    const candidates = new Map<number, QueueMediaIdRemap | "ambiguous">()

    for (const entry of entries) {
        if (!entry) continue
        const publicId = toPositiveInt(entry.mediaId)
        if (publicId !== null) {
            validPublicIds.add(publicId)
        }
        const internalId = toPositiveInt(entry.media?.id)
        if (publicId === null || internalId === null || internalId === publicId) {
            continue
        }
        const malId = toPositiveInt(entry.media?.idMal) ?? toPositiveInt(entry.media?.myanimelistId)
        const mediaFormat = typeof entry.media?.format === "string" && entry.media.format.trim() !== ""
            ? entry.media.format
            : null

        const existing = candidates.get(internalId)
        if (existing === "ambiguous") continue
        if (existing) {
            if (existing.mediaId !== publicId) {
                candidates.set(internalId, "ambiguous")
            } else if ((existing.malId == null && malId != null) || (existing.mediaFormat == null && mediaFormat != null)) {
                candidates.set(internalId, {
                    mediaId: publicId,
                    malId: existing.malId ?? malId,
                    mediaFormat: existing.mediaFormat ?? mediaFormat,
                })
            }
        } else {
            candidates.set(internalId, { mediaId: publicId, malId, mediaFormat })
        }
    }

    const remap = new Map<number, QueueMediaIdRemap>()
    for (const [internalId, target] of candidates) {
        if (target === "ambiguous" || validPublicIds.has(internalId)) continue
        remap.set(internalId, target)
    }
    return remap
}

/**
 * Repara un `PlaylistItem` cuyo `mediaId` persistido es una PK interna obsoleta de SQLite.
 * Devuelve la misma referencia si el ítem ya es válido o no tiene reemplazo seguro.
 */
export function reconcilePlaylistItem(
    item: PlaylistItem,
    remap: ReadonlyMap<number, QueueMediaIdRemap>,
): PlaylistItem {
    if (remap.size === 0 || !(item.mediaId > 0)) return item
    const target = remap.get(item.mediaId)
    if (!target) return item

    const nextId = item.id === item.mediaId ? target.mediaId : item.id
    const nextMalId = item.malId != null && item.malId > 0 ? item.malId : (target.malId ?? item.malId)
    const nextMediaFormat = item.mediaFormat ?? target.mediaFormat ?? undefined

    return {
        ...item,
        id: nextId,
        mediaId: target.mediaId,
        ...(nextMalId !== undefined ? { malId: nextMalId } : {}),
        ...(nextMediaFormat !== undefined ? { mediaFormat: nextMediaFormat } : {}),
    }
}

/**
 * Resuelve un número de episodio estable para películas/OVAs/especiales:
 * las películas (`MOVIE`) siempre usan `1` para evitar que años o números
 * del nombre de archivo (`parsedInfo.episode`) rompan la deduplicación y el resume.
 */
export function resolveMovieEpisodeNumber(
    mediaFormat: string | null | undefined,
    localFile?: { metadata?: { episode?: number | null } | null; parsedInfo?: { episode?: string | null } | null } | null,
): number {
    if (mediaFormat?.toUpperCase() === "MOVIE") return 1
    const metaEp = Number(localFile?.metadata?.episode)
    if (Number.isFinite(metaEp) && metaEp > 0) return metaEp
    const parsedEp = Number(localFile?.parsedInfo?.episode)
    if (Number.isFinite(parsedEp) && parsedEp > 0) return parsedEp
    return 1
}

/** Selecciona el primer archivo local con ruta reproducible no vacía. */
export function pickPlayableLocalFile<T extends { path?: string | null }>(
    localFiles: readonly T[] | null | undefined,
): T | undefined {
    return localFiles?.find((file) => Boolean(file?.path))
}

/** Construye un `PlaylistItem` consistente para películas, OVAs y especiales en Mi Lista. */
export function buildMoviePlaylistItem(params: {
    mediaId: number
    title: string
    playableUrl: string
    mediaFormat?: string | null
    malId?: number | null
    posterThumbnail?: string
    bannerThumbnail?: string
    localFile?: { metadata?: { episode?: number | null } | null; parsedInfo?: { episode?: string | null } | null } | null
}): PlaylistItem {
    const mediaFormat = params.mediaFormat ?? "MOVIE"
    const upper = mediaFormat.toUpperCase()
    const subtitle = upper === "OVA" ? "OVA" : upper === "SPECIAL" ? "Especial" : "Película"
    const fallbackThumbnail =
        params.bannerThumbnail && params.bannerThumbnail !== params.posterThumbnail
            ? params.bannerThumbnail
            : undefined
    return {
        id: params.mediaId,
        title: params.title,
        subtitle,
        playableUrl: params.playableUrl,
        thumbnail: params.posterThumbnail ?? "",
        ...(fallbackThumbnail ? { fallbackThumbnail } : {}),
        mediaId: params.mediaId,
        episodeNumber: resolveMovieEpisodeNumber(mediaFormat, params.localFile),
        malId: params.malId ?? null,
        mediaFormat,
    }
}

function hydrateQueueItem(existing: PlaylistItem, incoming: PlaylistItem): PlaylistItem {
    const nextSubtitle = existing.subtitle || incoming.subtitle
    const nextThumbnail = existing.thumbnail || incoming.thumbnail
    const nextFallback = existing.fallbackThumbnail || incoming.fallbackThumbnail
    const nextMalId = existing.malId ?? incoming.malId
    const nextMediaFormat = existing.mediaFormat ?? incoming.mediaFormat
    const nextEpisodeNumber = existing.episodeNumber ?? incoming.episodeNumber
    if (
        nextSubtitle === existing.subtitle &&
        nextThumbnail === existing.thumbnail &&
        nextFallback === existing.fallbackThumbnail &&
        nextMalId === existing.malId &&
        nextMediaFormat === existing.mediaFormat &&
        nextEpisodeNumber === existing.episodeNumber
    ) {
        return existing
    }
    return {
        ...existing,
        ...(nextSubtitle !== undefined ? { subtitle: nextSubtitle } : {}),
        ...(nextThumbnail !== undefined ? { thumbnail: nextThumbnail } : {}),
        ...(nextFallback !== undefined ? { fallbackThumbnail: nextFallback } : {}),
        ...(nextMalId !== undefined ? { malId: nextMalId } : {}),
        ...(nextMediaFormat !== undefined ? { mediaFormat: nextMediaFormat } : {}),
        ...(nextEpisodeNumber !== undefined ? { episodeNumber: nextEpisodeNumber } : {}),
    }
}

/**
 * Compara dos elementos de Mi Lista sin importar si provienen de la ficha de serie/película
 * (`id: mediaId`) o del maratón/aleatorio (`id: file.path`).
 */
export function isSameQueueItem(a: QueueIdentity, b: QueueIdentity): boolean {
    if (a.id === b.id && (a.episodeNumber === b.episodeNumber || a.episodeNumber == null || b.episodeNumber == null)) {
        return true
    }
    if (a.mediaId > 0 && a.mediaId === b.mediaId) {
        if (a.episodeNumber != null && b.episodeNumber != null && a.episodeNumber === b.episodeNumber) {
            return true
        }
        if (a.mediaFormat?.toUpperCase() === "MOVIE" && b.mediaFormat?.toUpperCase() === "MOVIE") {
            return true
        }
    }
    if (
        Boolean(a.playableUrl) &&
        a.playableUrl === b.playableUrl &&
        (a.episodeNumber === b.episodeNumber || a.episodeNumber == null || b.episodeNumber == null)
    ) {
        return true
    }
    return false
}

interface QueueState {
    playlistQueue: PlaylistItem[]
    currentQueueIndex: number
    activeQueuePlayItem: PlaylistItem | null
    queueRepeatMode: QueueRepeatMode
    /**
     * Señal transitoria (no persistida): se incrementa en cada `addToQueue`
     * para que la capa UI abra el sidebar. Evita que el store de dominio
     * importe el UI store (inversión de dependencia vía suscripción).
     */
    queueOpenSignal: number
    /** `openSidebar: false` agrega sin abrir el panel (acciones en lote como la cola rápida de episodios). */
    addToQueue: (item: PlaylistItem, options?: { openSidebar?: boolean }) => void
    removeFromQueue: (index: number) => void
    clearQueue: () => void
    setCurrentQueueIndex: (index: number) => void
    /** Sincroniza `currentQueueIndex` sin montar el reproductor global de cola (p. ej. al avanzar dentro de SeriesDetail). */
    syncQueueIndex: (index: number) => void
    setActiveQueuePlayItem: (item: PlaylistItem | null) => void
    shuffleQueue: () => void
    playPrevious: () => void
    moveQueueItem: (fromIndex: number, toIndex: number) => void
    setQueueRepeatMode: (mode: QueueRepeatMode) => void
    /** Repara ítems persistidos con PKs internas obsoletas usando la colección cargada. */
    reconcileMediaIds: (entries: readonly (QueueReconciliationEntry | null | undefined)[]) => void
}

export const useQueueStore = create<QueueState>()(
    devtools(
        subscribeWithSelector(
            persist(
                (set) => ({
                    playlistQueue: [],
                    currentQueueIndex: -1,
                    activeQueuePlayItem: null,
                    queueRepeatMode: "off" as QueueRepeatMode,
                    queueOpenSignal: 0,
                    addToQueue: (item, options) => {
                        if (!item.playableUrl) return;
                        set((state) => {
                            const existingIdx = state.playlistQueue.findIndex(i => isSameQueueItem(i, item));
                            const nextOpenSignal = options?.openSidebar === false ? state.queueOpenSignal : state.queueOpenSignal + 1;
                            if (existingIdx < 0) {
                                return {
                                    queueOpenSignal: nextOpenSignal,
                                    playlistQueue: [...state.playlistQueue, item],
                                };
                            }
                            const hydrated = hydrateQueueItem(state.playlistQueue[existingIdx], item);
                            if (hydrated === state.playlistQueue[existingIdx]) {
                                return { queueOpenSignal: nextOpenSignal };
                            }
                            const nextQueue = [...state.playlistQueue];
                            nextQueue[existingIdx] = hydrated;
                            return {
                                queueOpenSignal: nextOpenSignal,
                                playlistQueue: nextQueue,
                            };
                        })
                    },
                    removeFromQueue: (index) => set((state) => {
                        if (index < 0 || index >= state.playlistQueue.length) return {};
                        const nextQueue = state.playlistQueue.filter((_, i) => i !== index);
                        const isPlayingOverlay = state.activeQueuePlayItem !== null;
                        let nextIndex = state.currentQueueIndex;
                        let nextPlayItem: PlaylistItem | null = state.activeQueuePlayItem;

                        if (index === state.currentQueueIndex) {
                            nextIndex = -1;
                            nextPlayItem = null;
                        } else if (index < state.currentQueueIndex) {
                            nextIndex = state.currentQueueIndex - 1;
                            nextPlayItem = isPlayingOverlay ? (nextQueue[nextIndex] || null) : null;
                        }
                        if (nextQueue.length === 0) {
                            nextIndex = -1;
                            nextPlayItem = null;
                        }

                        return {
                            playlistQueue: nextQueue,
                            currentQueueIndex: nextIndex,
                            activeQueuePlayItem: nextPlayItem
                        };
                    }),
                    clearQueue: () => set({ playlistQueue: [], currentQueueIndex: -1, activeQueuePlayItem: null }),
                    setCurrentQueueIndex: (index) => set((state) => {
                        const item = index >= 0 && index < state.playlistQueue.length ? state.playlistQueue[index] : null;
                        if (!item) {
                            return { currentQueueIndex: -1, activeQueuePlayItem: null };
                        }
                        if (!state.activeQueuePlayItem) {
                            requestPlaybackFullscreen();
                        }
                        return { currentQueueIndex: index, activeQueuePlayItem: item };
                    }),
                    syncQueueIndex: (index) => set((state) => {
                        if (index < 0 || index >= state.playlistQueue.length) {
                            return { currentQueueIndex: -1, activeQueuePlayItem: null };
                        }
                        return { currentQueueIndex: index, activeQueuePlayItem: null };
                    }),
                    setActiveQueuePlayItem: (item) => set((state) => {
                        if (!item) {
                            return { activeQueuePlayItem: null, currentQueueIndex: -1 };
                        }
                        if (!state.activeQueuePlayItem) {
                            requestPlaybackFullscreen();
                        }
                        const idx = state.playlistQueue.findIndex(i => isSameQueueItem(i, item));
                        return { activeQueuePlayItem: item, currentQueueIndex: idx };
                    }),
                    shuffleQueue: () => set((state) => {
                        if (state.playlistQueue.length <= 1) return {}
                        const activeItem = state.activeQueuePlayItem ?? (state.currentQueueIndex >= 0 ? state.playlistQueue[state.currentQueueIndex] : null)
                        const arr = [...state.playlistQueue]
                        for (let i = arr.length - 1; i > 0; i--) {
                            const j = Math.floor(Math.random() * (i + 1))
                            const tmp = arr[i]
                            arr[i] = arr[j]
                            arr[j] = tmp
                        }
                        let newIndex = state.currentQueueIndex
                        if (activeItem) {
                            const found = arr.findIndex(it => isSameQueueItem(it, activeItem))
                            newIndex = found !== -1 ? found : -1
                        }
                        const isPlayingOverlay = state.activeQueuePlayItem !== null
                        const newActive = isPlayingOverlay
                            ? (newIndex !== -1 ? (arr[newIndex] ?? state.activeQueuePlayItem) : state.activeQueuePlayItem)
                            : null
                        return { playlistQueue: arr, currentQueueIndex: newIndex, activeQueuePlayItem: newActive }
                    }),
                    playPrevious: () => set((state) => {
                        if (state.playlistQueue.length === 0) return {}
                        if (state.currentQueueIndex === -1 && state.activeQueuePlayItem !== null) return {}
                        let targetIdx = -1
                        if (state.currentQueueIndex > 0) {
                            targetIdx = state.currentQueueIndex - 1
                        } else if (state.queueRepeatMode === "all" && state.playlistQueue.length > 0) {
                            targetIdx = state.playlistQueue.length - 1
                        }
                        if (targetIdx < 0) return {}
                        const targetItem = state.playlistQueue[targetIdx] ?? null
                        if (targetItem && !state.activeQueuePlayItem) {
                            requestPlaybackFullscreen()
                        }
                        return { currentQueueIndex: targetIdx, activeQueuePlayItem: targetItem }
                    }),
                    moveQueueItem: (fromIndex, toIndex) => set((state) => {
                        const len = state.playlistQueue.length
                        if (fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len || fromIndex === toIndex) return {}
                        const next = [...state.playlistQueue]
                        const [moved] = next.splice(fromIndex, 1)
                        next.splice(toIndex, 0, moved)
                        let nextIdx = state.currentQueueIndex
                        if (state.currentQueueIndex >= 0) {
                            if (state.currentQueueIndex === fromIndex) {
                                nextIdx = toIndex
                            } else if (fromIndex < state.currentQueueIndex && toIndex >= state.currentQueueIndex) {
                                nextIdx = state.currentQueueIndex - 1
                            } else if (fromIndex > state.currentQueueIndex && toIndex <= state.currentQueueIndex) {
                                nextIdx = state.currentQueueIndex + 1
                            }
                        }
                        const isPlayingOverlay = state.activeQueuePlayItem !== null
                        const nextActive = isPlayingOverlay
                            ? (nextIdx !== -1 ? (next[nextIdx] ?? state.activeQueuePlayItem) : state.activeQueuePlayItem)
                            : null
                        return { playlistQueue: next, currentQueueIndex: nextIdx, activeQueuePlayItem: nextActive }
                    }),
                    setQueueRepeatMode: (mode) => set({ queueRepeatMode: mode }),
                    reconcileMediaIds: (entries) => {
                        const remap = buildQueueMediaIdRemap(entries)
                        if (remap.size === 0) return
                        set((state) => {
                            let queueChanged = false
                            const nextQueue = state.playlistQueue.map((item) => {
                                const reconciled = reconcilePlaylistItem(item, remap)
                                if (reconciled !== item) queueChanged = true
                                return reconciled
                            })
                            const nextActive = state.activeQueuePlayItem
                                ? reconcilePlaylistItem(state.activeQueuePlayItem, remap)
                                : null
                            const activeChanged = nextActive !== state.activeQueuePlayItem
                            if (!queueChanged && !activeChanged) return {}
                            return {
                                ...(queueChanged ? { playlistQueue: nextQueue } : {}),
                                ...(activeChanged ? { activeQueuePlayItem: nextActive } : {}),
                            }
                        })
                    },
                }),
                {
                    name: "kamehouse-queue-settings",
                    partialize: (state) => {
                        const persistedQueue = Array.isArray(state.playlistQueue) ? state.playlistQueue.slice(0, 50) : []
                        const validIndex =
                            typeof state.currentQueueIndex === "number" &&
                            state.currentQueueIndex >= 0 &&
                            state.currentQueueIndex < persistedQueue.length
                                ? state.currentQueueIndex
                                : -1
                        return {
                            playlistQueue: persistedQueue,
                            currentQueueIndex: validIndex,
                            queueRepeatMode: state.queueRepeatMode,
                        }
                    },
                    merge: (persistedState, currentState) => {
                        const rec = (persistedState ?? {}) as Partial<QueueState>
                        const queue = Array.isArray(rec.playlistQueue)
                            ? rec.playlistQueue.filter((item): item is PlaylistItem => Boolean(item && typeof item === "object" && item.playableUrl)).slice(0, 50)
                            : []
                        const idx =
                            typeof rec.currentQueueIndex === "number" &&
                            rec.currentQueueIndex >= 0 &&
                            rec.currentQueueIndex < queue.length
                                ? rec.currentQueueIndex
                                : -1
                        const repeatMode = rec.queueRepeatMode && VALID_REPEAT_MODES.has(rec.queueRepeatMode)
                            ? rec.queueRepeatMode
                            : currentState.queueRepeatMode
                        return {
                            ...currentState,
                            playlistQueue: queue,
                            currentQueueIndex: idx,
                            activeQueuePlayItem: null,
                            queueRepeatMode: repeatMode,
                        }
                    },
                }
            )
        )
    )
)
