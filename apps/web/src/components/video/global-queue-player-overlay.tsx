import React from "react"
import { useShallow } from "zustand/react/shallow"
import { useQueueStore } from "@/lib/stores/queue-store"
import { resolveQueueNavigation, type QueueNavigationState, type QueueRepeatMode } from "./queue-navigation"

export { resolveQueueNavigation, type QueueNavigationState, type QueueRepeatMode }

const LazyActiveQueuePlayer = React.lazy(() => import("./active-queue-player"))

export const GlobalQueuePlayerOverlay = React.memo(function GlobalQueuePlayerOverlay() {
    const {
        activeQueuePlayItem,
        playlistQueue,
        currentQueueIndex,
        queueRepeatMode,
    } = useQueueStore(
        useShallow((state) => ({
            activeQueuePlayItem: state.activeQueuePlayItem,
            playlistQueue: state.playlistQueue,
            currentQueueIndex: state.currentQueueIndex,
            queueRepeatMode: state.queueRepeatMode,
        })),
    )

    if (!activeQueuePlayItem) return null

    return (
        <React.Suspense fallback={null}>
            <LazyActiveQueuePlayer
                activeQueuePlayItem={activeQueuePlayItem}
                playlistQueue={playlistQueue}
                currentQueueIndex={currentQueueIndex}
                queueRepeatMode={queueRepeatMode}
            />
        </React.Suspense>
    )
})
