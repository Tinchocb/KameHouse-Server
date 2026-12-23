import { persistLibraryPatch } from "@/lib/server/persist-settings"
import { useCallback, useState } from "react"
import { useQueryClient, type QueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { fetchAnimeEntry, fetchAnimeEntryLocalFiles } from "@/api/hooks/anime_entries.hooks"
import { chronologyEpisodeFilesQueryOptions } from "@/api/hooks/library-episode.hooks"
import type { VolumeData } from "@/components/chronology/types"
import type { SpanProgress } from "@/components/chronology/data/spanProgress"
import {
    buildMarathonPlan,
    marathonAdded,
    marathonEpisodeRefs,
    marathonStartEpisode,
    marathonSummary,
    mergeMarathon,
    spansForMarathon,
    type LocalFileIndex,
    type MarathonEpisodeFile,
    type MarathonEpisodeRef,
    type MarathonMode,
    type MarathonPlan,
} from "@/components/chronology/data/marathon"
import { buildVideoThumbnailUrl } from "@/lib/helpers/images"
import { usePlayerStore, useQueueStore, useUIStore } from "@/lib/store"
import { isSameQueueItem, type PlaylistItem } from "@/lib/stores/queue-store"

interface PendingMarathon {
    plan: MarathonPlan
    existingCount: number
}

/** Episodios de un archivo local: los de metadatos (incluidos dobles) o el que dedujo el escáner. */
function episodesOfFile(file: {
    metadata?: { episode?: number; episodes?: number[] } | null
    parsedInfo?: { episode?: string } | null
}): number[] {
    const primary = file.metadata?.episode || Number(file.parsedInfo?.episode)
    const out: number[] = []
    if (Number.isFinite(primary) && Number(primary) > 0) out.push(Number(primary))
    if (Array.isArray(file.metadata?.episodes)) {
        for (const ep of file.metadata.episodes) {
            if (Number.isFinite(ep) && ep > 0 && !out.includes(ep)) out.push(ep)
        }
    }
    return out
}

async function fetchFileIndex(
    refs: readonly MarathonEpisodeRef[],
    queryClient: QueryClient,
): Promise<LocalFileIndex> {
    const mediaIds = [...new Set(refs.map((r) => r.mediaId))]
    const tmdbByMediaId = new Map<number, number>()
    for (const ref of refs) {
        if (ref.tmdbId && !tmdbByMediaId.has(ref.mediaId)) {
            tmdbByMediaId.set(ref.mediaId, ref.tmdbId)
        }
    }

    const chronologyFilesPromise = queryClient
        .ensureQueryData(chronologyEpisodeFilesQueryOptions)
        .catch(() => [])

    const entryResultsPromise = Promise.all(
        mediaIds.map(async (mediaId) => {
            const entry = await fetchAnimeEntry(mediaId).catch(() => null)
            const localFiles =
                entry?.localFiles && entry.localFiles.length > 0
                    ? entry.localFiles
                    : ((await fetchAnimeEntryLocalFiles(mediaId)) ?? [])
            return { mediaId, entry, localFiles }
        }),
    )

    const [chronologyFiles, entryResults] = await Promise.all([
        chronologyFilesPromise,
        entryResultsPromise,
    ])

    const stillByTmdbEpisode = new Map<string, string>()
    for (const f of chronologyFiles ?? []) {
        const img = f.hasImage ? f.path?.trim() : ""
        if (img) stillByTmdbEpisode.set(`${f.tmdbId}:${f.absoluteEpisode}`, img)
    }

    const index = new Map<number, Map<number, MarathonEpisodeFile>>()
    for (const { mediaId, entry, localFiles } of entryResults) {
        const stillByEpisode = new Map<number, string>()
        for (const ep of entry?.episodes ?? []) {
            const img = ep.episodeMetadata?.image?.trim()
            if (!img) continue
            if (ep.absoluteEpisodeNumber > 0) stillByEpisode.set(ep.absoluteEpisodeNumber, img)
            if (ep.episodeNumber > 0 && !stillByEpisode.has(ep.episodeNumber)) {
                stillByEpisode.set(ep.episodeNumber, img)
            }
        }

        const tmdbId = entry?.media?.tmdbId || tmdbByMediaId.get(mediaId)
        const malId = entry?.media?.idMal ?? null
        const byEpisode = new Map<number, MarathonEpisodeFile>()
        for (const file of localFiles) {
            if (!file.path) continue
            for (const ep of episodesOfFile(file)) {
                if (byEpisode.has(ep)) continue
                const still =
                    stillByEpisode.get(ep) ||
                    (tmdbId ? stillByTmdbEpisode.get(`${tmdbId}:${ep}`) : undefined)
                byEpisode.set(ep, {
                    path: file.path,
                    thumbnail: still || buildVideoThumbnailUrl(file),
                    ...(malId != null ? { malId } : {}),
                })
            }
        }
        index.set(mediaId, byEpisode)
    }
    return index
}

/** Empieza el maratón por el primer elemento nuevo de Mi Lista, igual que el modo Maratón del resto de la app. */
function startMarathonPlayback(targetItem: PlaylistItem) {
    const queue = useQueueStore.getState().playlistQueue
    const index = queue.findIndex((i) => isSameQueueItem(i, targetItem))
    if (index < 0) return
    useQueueStore.getState().setCurrentQueueIndex(index)
    useUIStore.getState().setGlobalQueueOpen(false)
    usePlayerStore.getState().setMarathonMode(true)
    persistLibraryPatch({ marathonMode: true })
}

/**
 * "Maratón desde acá": arma en Mi Lista los episodios desde un lapso hasta el final de su era.
 * Si Mi Lista ya tiene contenido no la pisa: pregunta si se añade al final o se reemplaza.
 */
export function useMarathonFromHere(
    orderedVolumes: readonly VolumeData[],
    progressById: ReadonlyMap<string, SpanProgress>,
) {
    const queryClient = useQueryClient()
    const [pending, setPending] = useState<PendingMarathon | null>(null)
    const [busyId, setBusyId] = useState<string | null>(null)

    const commit = useCallback((plan: MarathonPlan, mode: MarathonMode) => {
        const store = useQueueStore.getState()
        const existingCount = store.playlistQueue.length
        const merged = mergeMarathon(store.playlistQueue, plan.items, mode)
        const added = marathonAdded(existingCount, merged.length, mode)
        if (mode === "replace") {
            useQueueStore.setState({
                playlistQueue: merged,
                currentQueueIndex: -1,
                activeQueuePlayItem: null,
            })
        } else {
            const activeItem = store.activeQueuePlayItem
            const hydratedActive = activeItem
                ? (merged.find((i) => isSameQueueItem(i, activeItem)) ?? activeItem)
                : null
            const nextIndex =
                store.currentQueueIndex >= 0 && store.currentQueueIndex < merged.length
                    ? store.currentQueueIndex
                    : -1
            useQueueStore.setState({
                playlistQueue: merged,
                currentQueueIndex: nextIndex,
                activeQueuePlayItem: hydratedActive,
            })
        }
        useUIStore.getState().setGlobalQueueOpen(true)
        const first = plan.items[0]
        const firstPlayable = first ? merged.find((i) => isSameQueueItem(i, first)) : undefined
        const action = firstPlayable
            ? { label: "Empezar maratón", onClick: () => startMarathonPlayback(firstPlayable) }
            : undefined
        if (mode === "append" && added === 0) {
            toast.info(firstPlayable ? "Estos episodios ya están en Mi Lista" : "Mi Lista está llena", {
                description: marathonSummary(added, plan),
                action,
            })
            return
        }
        toast.success(mode === "replace" ? "Mi Lista reemplazada por el maratón" : "Maratón añadido a Mi Lista", {
            description: marathonSummary(added, plan),
            action,
        })
    }, [])

    const startMarathon = useCallback(
        async (volume: VolumeData) => {
            if (volume.episodesCount === 0) {
                toast.info("Este lapso se omite en Dragon Ball Z Kai.", {
                    description: "Cambia a la versión Z si quieres ver los episodios de relleno.",
                })
                return
            }
            const spans = spansForMarathon(orderedVolumes, volume.id, "span")
            const firstEpisode = marathonStartEpisode(volume, progressById.get(volume.id))
            const refs = marathonEpisodeRefs(spans, firstEpisode)
            if (refs.length === 0) {
                toast.info(`La serie ${volume.seriesTag} no está en tu biblioteca.`, {
                    description: "Revisa tus carpetas en Ajustes › Biblioteca.",
                })
                return
            }
            setBusyId(volume.id)
            try {
                const index = await fetchFileIndex(refs, queryClient)
                const plan = buildMarathonPlan(refs, index)
                if (plan.items.length === 0) {
                    toast.error("No se pudo armar el maratón", {
                        description: "Los episodios no tienen archivos locales. Revisa tus carpetas en Ajustes › Biblioteca.",
                    })
                    return
                }
                const existingCount = useQueueStore.getState().playlistQueue.length
                if (existingCount > 0) setPending({ plan, existingCount })
                else commit(plan, "replace")
            } catch (err) {
                console.error("[Maratón] no se pudo armar:", err)
                toast.error("No se pudo armar el maratón", { description: "Inténtalo de nuevo." })
            } finally {
                setBusyId(null)
            }
        },
        [orderedVolumes, progressById, queryClient, commit],
    )

    const resolvePending = useCallback(
        (mode: MarathonMode | null) => {
            if (pending && mode) commit(pending.plan, mode)
            setPending(null)
        },
        [pending, commit],
    )

    return { startMarathon, busyId, pending, resolvePending }
}
