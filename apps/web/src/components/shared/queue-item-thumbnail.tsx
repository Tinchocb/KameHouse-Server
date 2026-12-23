import React from "react"
import { DeferredImage } from "@/components/shared/deferred-image"
import { buildVideoThumbnailUrl } from "@/lib/helpers/images"
import type { PlaylistItem } from "@/lib/stores/queue-store"

interface QueueItemThumbnailProps {
    item: Pick<PlaylistItem, "thumbnail" | "fallbackThumbnail" | "playableUrl" | "title">
    alt: string
    className?: string
    emptyFallback?: React.ReactNode
}

const isVideoThumbnailUrl = (url: string | undefined) =>
    Boolean(url && url.includes("/api/v1/video-thumbnail"))

/**
 * Resuelve las miniaturas candidatas de un elemento de Mi Lista en orden de prioridad:
 * 1. `item.thumbnail` (still del episodio, póster o frame ya versionado).
 * 2. Fotograma extraído de `item.playableUrl` si todavía no se probó `/api/v1/video-thumbnail`
 *    (también repara ítems guardados sin miniatura de sesiones anteriores).
 * 3. `item.fallbackThumbnail` (p. ej. arte curado 16:9 de la saga).
 */
export function queueThumbnailCandidates(
    item: Pick<PlaylistItem, "thumbnail" | "fallbackThumbnail" | "playableUrl">,
): string[] {
    const primary = item.thumbnail?.trim() || ""
    const fallback = item.fallbackThumbnail?.trim() || ""
    const playable = item.playableUrl?.trim() || ""
    const list: string[] = []

    const pushUnique = (url: string) => {
        if (url && !list.includes(url)) list.push(url)
    }

    pushUnique(primary)
    if (playable && !isVideoThumbnailUrl(primary) && !isVideoThumbnailUrl(fallback)) {
        pushUnique(buildVideoThumbnailUrl({ path: playable }))
    }
    pushUnique(fallback)

    return list
}

export const QueueItemThumbnail: React.FC<QueueItemThumbnailProps> = ({
    item,
    alt,
    className,
    emptyFallback = null,
}) => {
    const candidates = queueThumbnailCandidates(item)
    const signature = candidates.join("\n")
    const [prevSignature, setPrevSignature] = React.useState(signature)
    const [attempt, setAttempt] = React.useState(0)

    if (signature !== prevSignature) {
        setPrevSignature(signature)
        setAttempt(0)
    }

    const activeSrc = candidates[attempt]
    if (!activeSrc) {
        return <>{emptyFallback}</>
    }

    return (
        <DeferredImage
            src={activeSrc}
            alt={alt}
            className={className}
            showSkeleton={false}
            priority={attempt > 0}
            onError={() => {
                if (attempt + 1 < candidates.length) {
                    setAttempt((current) => current + 1)
                }
            }}
        />
    )
}
