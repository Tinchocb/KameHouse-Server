import type { PlaylistItem } from "@/lib/stores/queue-store"

export type QueueRepeatMode = "off" | "all" | "one"

export interface QueueNavigationState {
    hasQueuePosition: boolean
    nextItem: PlaylistItem | null
    nextIndex: number | null
    hasNext: boolean
    previousItem: PlaylistItem | null
    previousIndex: number | null
    hasPrevious: boolean
}

/**
 * Resuelve siguiente y anterior dentro de Mi Lista.
 * Cuando `currentQueueIndex === -1` (ítem fuera de la cola), evita que
 * `currentQueueIndex + 1` evalúe `0 < length` y salte por error a `playlistQueue[0]`.
 */
export function resolveQueueNavigation(
    activeItem: PlaylistItem | null,
    playlistQueue: readonly PlaylistItem[],
    currentQueueIndex: number,
    queueRepeatMode: QueueRepeatMode,
): QueueNavigationState {
    if (!activeItem) {
        return {
            hasQueuePosition: false,
            nextItem: null,
            nextIndex: null,
            hasNext: false,
            previousItem: null,
            previousIndex: null,
            hasPrevious: false,
        }
    }

    const hasQueuePosition = currentQueueIndex >= 0 && currentQueueIndex < playlistQueue.length

    let nextItem: PlaylistItem | null = null
    let nextIndex: number | null = null
    if (queueRepeatMode === "one") {
        nextItem = activeItem
        nextIndex = hasQueuePosition ? currentQueueIndex : null
    } else if (hasQueuePosition) {
        if (currentQueueIndex + 1 < playlistQueue.length) {
            nextIndex = currentQueueIndex + 1
            nextItem = playlistQueue[nextIndex] ?? null
        } else if (queueRepeatMode === "all" && playlistQueue.length > 0) {
            nextIndex = 0
            nextItem = playlistQueue[0] ?? null
        }
    }

    let previousItem: PlaylistItem | null = null
    let previousIndex: number | null = null
    if (hasQueuePosition) {
        if (currentQueueIndex > 0) {
            previousIndex = currentQueueIndex - 1
            previousItem = playlistQueue[previousIndex] ?? null
        } else if (queueRepeatMode === "all" && playlistQueue.length > 1) {
            previousIndex = playlistQueue.length - 1
            previousItem = playlistQueue[previousIndex] ?? null
        }
    }

    return {
        hasQueuePosition,
        nextItem,
        nextIndex,
        hasNext: Boolean(nextItem),
        previousItem,
        previousIndex,
        hasPrevious: Boolean(previousItem),
    }
}
