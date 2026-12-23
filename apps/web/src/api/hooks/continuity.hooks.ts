import { useEffect, useMemo } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { ApiError, isTransientStatus, useServerMutation, useServerQuery } from "@/api/client/requests"
import { UpdateContinuityWatchHistoryItem_Variables } from "@/api/generated/endpoint.types"
import {
    Continuity_UpdateWatchHistoryItemOptions,
    Continuity_WatchHistory,
    Continuity_WatchHistoryItem,
    Continuity_WatchHistoryItemResponse,
} from "@/api/generated/types"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { parseContinuityItemResponse } from "@/api/client/schemas"
import {
    clearPendingContinuity,
    flushPendingContinuity,
    isRecoverableSaveError,
    queuePendingContinuity,
} from "./continuity-pending"
import { confirmLocalProgress, getLocalProgress, mergeWithLocalProgress } from "./continuity-local"
import { continuityQueryKeys } from "@/lib/query-keys"

interface UpdateContinuityOptions {
    /**
     * Writer automático (sync periódico, mpv, tracking): reintenta 5xx con
     * backoff, no toastea en cada fallo y, sin red, encola el último progreso
     * para reenviarlo al reconectar.
     */
    background?: boolean
}

function buildUpdatedWatchHistoryItem(
    options: Continuity_UpdateWatchHistoryItemOptions,
    previous?: Continuity_WatchHistoryItem | null,
    nowIso = new Date().toISOString(),
): Continuity_WatchHistoryItem {
    return {
        kind: options.kind ?? previous?.kind ?? "mediastream",
        filepath:
            options.filepath ??
            (previous?.episodeNumber === options.episodeNumber ? previous.filepath : undefined) ??
            "",
        mediaId: options.mediaId,
        episodeNumber: options.episodeNumber,
        currentTime: options.currentTime,
        duration: options.duration,
        timeAdded: previous?.timeAdded ?? nowIso,
        timeUpdated: nowIso,
    }
}

export function useUpdateContinuityWatchHistoryItem({ background = false }: UpdateContinuityOptions = {}) {
    const queryClient = useQueryClient()
    const mutation = useServerMutation<boolean, UpdateContinuityWatchHistoryItem_Variables>({
        endpoint: API_ENDPOINTS.CONTINUITY.UpdateContinuityWatchHistoryItem.endpoint,
        method: API_ENDPOINTS.CONTINUITY.UpdateContinuityWatchHistoryItem.methods[0],
        mutationKey: [API_ENDPOINTS.CONTINUITY.UpdateContinuityWatchHistoryItem.key],
        onSuccess: async (_data, variables) => {
            const opts = variables?.options
            if (opts) {
                clearPendingContinuity(opts.mediaId)
                confirmLocalProgress(opts)
            }
            if (background) {
                // El sync periódico corre cada 15 s durante la reproducción: evitar tormenta
                // de GETs actualizando la caché existente in-place sin disparar refetches activos.
                if (opts) {
                    const nowIso = new Date().toISOString()
                    queryClient.setQueryData<Continuity_WatchHistory>(
                        continuityQueryKeys.history(),
                        (prev) => {
                            if (!prev) return prev
                            return {
                                ...prev,
                                [opts.mediaId]: buildUpdatedWatchHistoryItem(opts, prev[opts.mediaId], nowIso),
                            }
                        },
                    )
                    if (opts.mediaId != null) {
                        queryClient.setQueryData<Continuity_WatchHistoryItemResponse>(
                            continuityQueryKeys.item(opts.mediaId),
                            (prev) => {
                                if (!prev) return prev
                                return {
                                    ...prev,
                                    found: true,
                                    item: buildUpdatedWatchHistoryItem(opts, prev.item, nowIso),
                                }
                            },
                        )
                    }
                }
                await queryClient.invalidateQueries({
                    queryKey: continuityQueryKeys.history(),
                    refetchType: "none",
                })
                if (opts?.mediaId != null) {
                    await queryClient.invalidateQueries({
                        queryKey: continuityQueryKeys.item(opts.mediaId),
                        refetchType: "none",
                    })
                }
                return
            }
            await queryClient.invalidateQueries({ queryKey: continuityQueryKeys.history() })
            if (opts?.mediaId != null) {
                await queryClient.invalidateQueries({
                    queryKey: continuityQueryKeys.item(opts.mediaId),
                })
            }
        },
        ...(background && {
            retry: (failureCount: number, error: ApiError) =>
                error instanceof ApiError && isTransientStatus(error.status) && failureCount < 3,
            retryDelay: (attempt: number) => Math.min(1000 * 2 ** attempt, 8000),
            // Reemplaza el onError de useServerMutation (que toastea cada fallo):
            // con sync cada 15 s, irse offline sería un toast cada 15 s.
            onError: (error: ApiError, variables: UpdateContinuityWatchHistoryItem_Variables) => {
                if (isRecoverableSaveError(error)) {
                    queuePendingContinuity(variables)
                    toast.info("Sin conexión: el progreso se guardará al reconectar.", { id: "continuity-offline" })
                    return
                }
                toast.error("No se pudo guardar el progreso.", { id: "continuity-save-error" })
            },
        }),
    })

    const { mutateAsync } = mutation
    useEffect(() => {
        if (!background || typeof window === "undefined") return
        const flush = () => {
            void flushPendingContinuity(mutateAsync)
        }
        flush()
        window.addEventListener("online", flush)
        return () => window.removeEventListener("online", flush)
    }, [background, mutateAsync])

    return mutation
}

export function useGetContinuityWatchHistoryItem(id: number | string) {
    const numericId = Number(id)
    const query = useServerQuery<Continuity_WatchHistoryItemResponse>({
        endpoint: API_ENDPOINTS.CONTINUITY.GetContinuityWatchHistoryItem.endpoint.replace("{id}", String(numericId)),
        method: API_ENDPOINTS.CONTINUITY.GetContinuityWatchHistoryItem.methods[0],
        queryKey: continuityQueryKeys.item(numericId),
        enabled: Number.isFinite(numericId) && numericId > 0,
        staleTime: 30_000, // 30s: reduce refetch storms, still fresh enough for watch history
        refetchOnReconnect: true, // el global está en false; aquí sí importa revalidar al volver la red
        select: parseContinuityItemResponse,
    })
    // El espejo local (progreso aún no confirmado por el servidor) gana si es
    // más reciente, y cubre el hueco mientras la query todavía no respondió.
    // Se relee en cada render (lectura cacheada), así que al cerrar el
    // reproductor la página ya ve el último progreso aunque el refetch falle.
    const local = getLocalProgress(numericId)
    const serverData = query.data
    const data = useMemo(() => mergeWithLocalProgress(serverData, local), [serverData, local])
    return useMemo(() => ({ ...query, data }), [query, data])
}

export function useGetContinuityWatchHistory() {
    return useServerQuery<Continuity_WatchHistory>({
        endpoint: API_ENDPOINTS.CONTINUITY.GetContinuityWatchHistory.endpoint,
        method: API_ENDPOINTS.CONTINUITY.GetContinuityWatchHistory.methods[0],
        queryKey: continuityQueryKeys.history(),
        enabled: true,
        staleTime: 30_000, // 30s: reduce refetch storms
        refetchOnReconnect: true,
    })
}

