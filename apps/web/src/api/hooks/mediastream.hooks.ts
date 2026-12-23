import { ApiError, buildApiQuery, useServerMutation, useServerQuery } from "@/api/client/requests"
import { setServerSession } from "@/api/client/auth"
import { errorText } from "@/api/client/error-messages"
import {
    PreloadMediastreamMediaContainer_Variables,
    RequestMediastreamMediaContainer_Variables,
} from "@/api/generated/endpoint.types"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { Mediastream_MediaContainer } from "@/api/generated/types"
import { parseMediaContainer } from "@/api/client/schemas"
import { logger } from "@/lib/helpers/debug"
import { useMutation, useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"

export function useRequestMediastreamMediaContainer(variables: Partial<RequestMediastreamMediaContainer_Variables>, enabled: boolean) {
    return useServerQuery<Mediastream_MediaContainer, RequestMediastreamMediaContainer_Variables>({
        endpoint: API_ENDPOINTS.MEDIASTREAM.RequestMediastreamMediaContainer.endpoint,
        method: API_ENDPOINTS.MEDIASTREAM.RequestMediastreamMediaContainer.methods[0],
        // La preparación vincula una sesión al cliente y al archivo: todos los
        // argumentos enviados participan en la identidad, incluidas sus capacidades.
        queryKey: [API_ENDPOINTS.MEDIASTREAM.RequestMediastreamMediaContainer.key, variables],
        data: variables as RequestMediastreamMediaContainer_Variables,
        enabled: !!variables.path && !!variables.streamType && enabled,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        staleTime: Infinity,
        // Valida streamUrl/streamType antes de que el reproductor los use.
        select: parseMediaContainer,
        // El reproductor muestra el error en su overlay (ver streamRequestError);
        // un toast genérico encima sería redundante.
        muteError: true,
        // gcTime: 0 is load-bearing for CORRECTNESS, not just memory. This POST is a
        // server-side session bind: RequestPlayback sets clientMediaContainers[clientID]
        // and currentMediaContainer, and every stream request (segments, ranges,
        // subtitles) resolves the file from that binding. If cached data were reused on
        // episode change WITHOUT re-issuing the POST, the server would still point at the
        // previous file and stream the wrong episode. Evicting on unmount forces a fresh
        // bind every time. Do NOT raise this to "fix" refetching — warm via the
        // side-effect-free preload endpoint instead.
        gcTime: 0,
    })
}

// warmOnly es opcional para el cliente: el bool de Go vale false si no viene.
type PreloadMediastreamVariables = Omit<PreloadMediastreamMediaContainer_Variables, "warmOnly"> & { warmOnly?: boolean }

const PRELOAD_CACHE_TTL_MS = 15_000
const MAX_PRELOAD_CACHE_ENTRIES = 100

const preloadInFlight = new Map<string, Promise<boolean | undefined>>()
const preloadCompleted = new Map<string, { value: boolean | undefined; expiresAt: number }>()
let preloadCacheEpoch = 0

/** Limpia las cachés de deduplicación de preload para aislar tests unitarios. */
export function resetMediastreamPreloadCacheForTests(): void {
    preloadCacheEpoch += 1
    preloadInFlight.clear()
    preloadCompleted.clear()
}

function getPreloadCacheKey(variables: PreloadMediastreamVariables): string {
    return JSON.stringify([
        variables.path,
        variables.streamType,
        variables.audioStreamIndex,
        variables.preferredAudioLang ?? "",
        Boolean(variables.warmOnly),
    ])
}

function prunePreloadCache(now: number): void {
    for (const [key, entry] of preloadCompleted) {
        if (now >= entry.expiresAt) {
            preloadCompleted.delete(key)
        }
    }
    while (preloadCompleted.size >= MAX_PRELOAD_CACHE_ENTRIES) {
        const oldestKey = preloadCompleted.keys().next().value
        if (oldestKey === undefined) break
        preloadCompleted.delete(oldestKey)
    }
}

function preloadMediastreamMediaContainer(variables: PreloadMediastreamVariables): Promise<boolean | undefined> {
    const key = getPreloadCacheKey(variables)
    const now = Date.now()
    const cached = preloadCompleted.get(key)
    if (cached) {
        if (now < cached.expiresAt) {
            return Promise.resolve(cached.value)
        }
        preloadCompleted.delete(key)
    }

    const existing = preloadInFlight.get(key)
    if (existing) {
        return existing
    }

    const epoch = preloadCacheEpoch
    const request = buildApiQuery<boolean, PreloadMediastreamVariables>({
        endpoint: API_ENDPOINTS.MEDIASTREAM.PreloadMediastreamMediaContainer.endpoint,
        method: API_ENDPOINTS.MEDIASTREAM.PreloadMediastreamMediaContainer.methods[0],
        data: variables,
    })
        .then((result) => {
            if (epoch === preloadCacheEpoch) {
                const completedAt = Date.now()
                prunePreloadCache(completedAt)
                preloadCompleted.set(key, {
                    value: result,
                    expiresAt: completedAt + PRELOAD_CACHE_TTL_MS,
                })
            }
            return result
        })
        .finally(() => {
            if (preloadInFlight.get(key) === request) {
                preloadInFlight.delete(key)
            }
        })

    preloadInFlight.set(key, request)
    return request
}

export function usePreloadMediastreamMediaContainer() {
    return useMutation<boolean | undefined, ApiError, PreloadMediastreamVariables>({
        mutationKey: [API_ENDPOINTS.MEDIASTREAM.PreloadMediastreamMediaContainer.key],
        mutationFn: preloadMediastreamMediaContainer,
        onSuccess: async () => {
            logger("MEDIASTREAM").success("Preloaded mediastream media container")
        },
        onError: (error) => {
            const isUnauth =
                error.status === 401 ||
                error.data === "UNAUTHENTICATED" ||
                (typeof error.data === "object" &&
                    error.data !== null &&
                    (error.data as Record<string, unknown>).error === "UNAUTHENTICATED")
            if (isUnauth) {
                toast.error("Sesión no autorizada o expirada", { id: "mutation-err-unauth" })
                setServerSession(null)
            } else {
                toast.error(errorText(error, "No se pudo precargar el stream"))
            }
        },
    })
}

export function useMediastreamShutdownTranscodeStream() {
    return useServerMutation<boolean, { clientId: string }>({
        endpoint: API_ENDPOINTS.MEDIASTREAM.MediastreamShutdownTranscodeStream.endpoint,
        method: API_ENDPOINTS.MEDIASTREAM.MediastreamShutdownTranscodeStream.methods[0],
        mutationKey: [API_ENDPOINTS.MEDIASTREAM.MediastreamShutdownTranscodeStream.key],
        onSuccess: async () => {

        },
    })
}

interface FFmpegStatus {
    ffmpegAvailable: boolean
    ffprobeAvailable: boolean
    ffmpegPath: string
    ffprobePath: string
    ffmpegVersion: string
    ffprobeVersion: string
    isDownloading: boolean
    downloadProgress: number
    downloadStatus: string
    lastError?: string
}

export function useGetFFmpegStatus() {
    return useServerQuery<FFmpegStatus>({
        endpoint: API_ENDPOINTS.MEDIASTREAM.GetFFmpegStatus.endpoint,
        method: "GET",
        queryKey: [API_ENDPOINTS.MEDIASTREAM.GetFFmpegStatus.key],
        refetchInterval: (query) => {
            const data = query.state.data
            return data?.isDownloading ? 1000 : false
        },
    })
}

export function useInstallFFmpeg() {
    const qc = useQueryClient()
    return useServerMutation<{ started: boolean }, void>({
        endpoint: API_ENDPOINTS.MEDIASTREAM.InstallFFmpeg.endpoint,
        method: "POST",
        mutationKey: [API_ENDPOINTS.MEDIASTREAM.InstallFFmpeg.key],
        onSuccess: async () => {
            await qc.invalidateQueries({ queryKey: [API_ENDPOINTS.MEDIASTREAM.GetFFmpegStatus.key] })
            toast.info("Iniciando descarga e instalación de FFmpeg...")
        },
    })
}

