'use no memo'
import { useCallback, useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { aniskipQueryKeys } from "@/api/hooks/aniskip.hooks"
import { useMediastreamShutdownTranscodeStream, useRequestMediastreamMediaContainer } from "@/api/hooks/mediastream.hooks"
import type { Mediastream_MediaContainer } from "@/api/generated/types"
import { useSkipTimesStore } from "@/lib/store"
import type { getClientCapabilities } from "./client-capabilities"
import { computeAutoStartOffset, isValidOpeningWindow, resolveOpWindow, resolveRecapWindow, type AniSkipWindows, type Chapter } from "./skip-windows"
import { getCachedDriveTitleCard } from "./useDriveTitleCard"
import { withClientId } from "./stream-client-id"

export interface StandbyMediaReady {
    path: string
    streamType: string
    clientId: string
    data: Mediastream_MediaContainer
}

interface StandbySlot {
    path: string
    streamType: string
    clientId: string
}

interface UseNextEpisodePrestageProps {
    currentStreamUrl?: string
    nextStreamUrl?: string
    baseStreamType: string
    isLocal: boolean
    shouldPrestage: boolean
    clientCapabilities: ReturnType<typeof getClientCapabilities>
    nextMalId?: number | null
    nextMediaId?: number | null
    nextEpisodeNumber?: number
    autoSkipOpeningEnabled: boolean
    mediaFormat?: string | null
    nextMediaFormat?: string | null
}

const MAX_ADOPTED_STANDBY_IDS = 16

function makeStandbyClientId(): string {
    return `standby_${Math.random().toString(36).substring(2, 11)}`
}

function rememberAdoptedStandbyId(set: Set<string>, id: string): void {
    if (set.has(id)) {
        set.delete(id)
    }
    set.add(id)
    while (set.size > MAX_ADOPTED_STANDBY_IDS) {
        const oldest = set.values().next().value
        if (oldest === undefined) break
        set.delete(oldest)
    }
}

/**
 * Pre-etapa del siguiente episodio mientras aún se reproduce el actual:
 * solicita el container con un `clientId` dedicado de reserva y, si es Direct Play,
 * pre-carga metadata y el primer bloque en `nextStartOffset` (p. ej. fin del OP)
 * para que la transición sea inmediata al entrar al outro.
 */
export function useNextEpisodePrestage({
    currentStreamUrl,
    nextStreamUrl,
    baseStreamType,
    isLocal,
    shouldPrestage,
    clientCapabilities,
    nextMalId,
    nextMediaId,
    nextEpisodeNumber,
    autoSkipOpeningEnabled,
    mediaFormat,
    nextMediaFormat,
}: UseNextEpisodePrestageProps) {
    const queryClient = useQueryClient()
    const { mutate: shutdownTranscode } = useMediastreamShutdownTranscodeStream()
    const [standbySlot, setStandbySlot] = useState<StandbySlot | null>(null)
    const adoptedIdsRef = useRef<Set<string>>(new Set())
    const prebufferVideoRef = useRef<HTMLVideoElement | null>(null)

    const teardownPrebuffer = useCallback(() => {
        const v = prebufferVideoRef.current
        if (!v) return
        prebufferVideoRef.current = null
        try {
            v.pause()
            v.removeAttribute("src")
            v.load()
        } catch {
            // Ignorar si el entorno DOM (p. ej. tests) no implementa load()
        }
    }, [])

    const wantStandby = Boolean(
        shouldPrestage &&
        isLocal &&
        nextStreamUrl &&
        nextStreamUrl !== currentStreamUrl
    )

    useEffect(() => {
        if (!wantStandby || !nextStreamUrl) {
            const timer = setTimeout(() => {
                setStandbySlot((prev) => (prev === null ? prev : null))
            }, 0)
            return () => clearTimeout(timer)
        }
        const timer = setTimeout(() => {
            setStandbySlot((prev) => {
                if (prev && prev.path === nextStreamUrl && prev.streamType === baseStreamType) {
                    return prev
                }
                return {
                    path: nextStreamUrl,
                    streamType: baseStreamType,
                    clientId: makeStandbyClientId(),
                }
            })
        }, 0)
        return () => clearTimeout(timer)
    }, [wantStandby, nextStreamUrl, baseStreamType])

    // Shutdown any unadopted standby slot when replaced or unmounted
    useEffect(() => {
        const slot = standbySlot
        if (!slot) return
        const adoptedIds = adoptedIdsRef.current
        return () => {
            if (adoptedIds.delete(slot.clientId)) {
                return
            }
            shutdownTranscode({ clientId: slot.clientId })
        }
    }, [standbySlot, shutdownTranscode])

    const requestVariables = standbySlot
        ? {
              path: standbySlot.path,
              streamType: standbySlot.streamType as Parameters<typeof useRequestMediastreamMediaContainer>[0]["streamType"],
              clientID: standbySlot.clientId,
              force: false,
              clientCapabilities,
          }
        : {}

    const { data: standbyData } = useRequestMediastreamMediaContainer(requestVariables, Boolean(standbySlot))

    // Hidden off-DOM direct-play pre-buffer at opEnd / t=0
    useEffect(() => {
        if (!standbySlot || !standbyData?.streamUrl || standbyData.streamType !== "direct") {
            teardownPrebuffer()
            return
        }
        if (typeof document === "undefined") return

        const chapters: Chapter[] =
            standbyData.mediaInfo?.chapters?.map((c) => ({
                startTime: c.startTime || 0,
                endTime: c.endTime || 0,
                name: c.name || "",
                type: c.type,
            })) || []

        const cachedAniskip =
            (nextMalId || nextMediaId) && nextEpisodeNumber
                ? queryClient.getQueryData<AniSkipWindows>(aniskipQueryKeys.times(nextMalId, nextMediaId, nextEpisodeNumber))
                : undefined

        const storeKey = nextMalId || nextMediaId
        const seriesCache = storeKey ? useSkipTimesStore.getState().seriesSkipTimes[String(storeKey)] : undefined
        const skipTimesOp = resolveOpWindow(cachedAniskip, chapters, seriesCache)
        const cachedTitleCard = getCachedDriveTitleCard(
            standbySlot.path,
            skipTimesOp && isValidOpeningWindow(skipTimesOp) ? skipTimesOp.endTime : 0,
        )
        const skipTimesRecap = resolveRecapWindow(cachedAniskip, chapters, cachedTitleCard, skipTimesOp)
        const duration = standbyData.mediaInfo?.duration ?? 0

        const targetOffset = computeAutoStartOffset({
            enabled: autoSkipOpeningEnabled,
            skipTimesOp,
            skipTimesRecap,
            chapters,
            duration,
            mediaFormat: nextMediaFormat ?? mediaFormat,
        })

        const prebuffer = document.createElement("video")
        prebuffer.preload = "auto"
        prebuffer.muted = true
        prebuffer.playsInline = true
        prebuffer.crossOrigin = "anonymous"
        prebufferVideoRef.current = prebuffer

        let settled = false
        let seeked = false

        const cleanupListeners = () => {
            prebuffer.removeEventListener("loadedmetadata", onLoadedMetadata)
            prebuffer.removeEventListener("canplay", onCanPlay)
            prebuffer.removeEventListener("error", onError)
        }

        const onLoadedMetadata = () => {
            if (settled || seeked) return
            if (Number.isFinite(targetOffset) && targetOffset > 0) {
                seeked = true
                try {
                    prebuffer.currentTime = targetOffset
                } catch {
                    // Ignorar si aún no es seekable
                }
            }
        }

        const onCanPlay = () => {
            settled = true
            cleanupListeners()
        }

        const onError = () => {
            settled = true
            cleanupListeners()
        }

        prebuffer.addEventListener("loadedmetadata", onLoadedMetadata)
        prebuffer.addEventListener("canplay", onCanPlay)
        prebuffer.addEventListener("error", onError)
        prebuffer.src = withClientId(standbyData.streamUrl, standbySlot.clientId)

        return () => {
            cleanupListeners()
            teardownPrebuffer()
        }
    }, [
        standbySlot,
        standbyData,
        autoSkipOpeningEnabled,
        mediaFormat,
        nextMediaFormat,
        nextMalId,
        nextMediaId,
        nextEpisodeNumber,
        queryClient,
        teardownPrebuffer,
    ])

    const standbyReady: StandbyMediaReady | null =
        standbySlot && standbyData?.streamUrl
            ? {
                  path: standbySlot.path,
                  streamType: standbySlot.streamType,
                  clientId: standbySlot.clientId,
                  data: standbyData,
              }
            : null

    const markStandbyAdopted = useCallback((id: string) => {
        rememberAdoptedStandbyId(adoptedIdsRef.current, id)
    }, [])

    const consumeStandby = useCallback((adoptedId: string) => {
        rememberAdoptedStandbyId(adoptedIdsRef.current, adoptedId)
        teardownPrebuffer()
        setStandbySlot((prev) => (prev?.clientId === adoptedId ? null : prev))
    }, [teardownPrebuffer])

    return {
        standbyReady,
        markStandbyAdopted,
        consumeStandby,
    }
}
