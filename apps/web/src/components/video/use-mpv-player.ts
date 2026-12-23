import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { toast } from "sonner"
import { useWebSocket } from "@/hooks/use-websocket"
import { useApiWebSocketUrl } from "@/api/client/use-api-websocket-url"
import { useUpdateContinuityWatchHistoryItem } from "@/api/hooks/continuity.hooks"

interface MpvProgressEvent {
    currentTime: number
    duration: number
    paused: boolean
    mediaId: number
    episodeNumber: number
}

interface MpvInstallProgressEvent {
    phase: "downloading" | "extracting" | "verifying" | "ready" | "error"
    progress: number
    message: string
}

const MPV_INSTALL_TOAST_ID = "mpv-auto-install"

export interface MpvExitMeta {
    reachedEnd: boolean
    stopRequested: boolean
}

interface UseMpvPlayerOptions {
    /** Playable target for mpv: absolute file path on the server machine or local HTTP proxy URL. */
    path?: string
    /** Canonical library path (e.g. `gdrive://...` or local path) saved to continuity history. Defaults to `path`. */
    filepath?: string
    title?: string
    mediaId?: number
    episodeNumber?: number
    /** Optional 1-based mpv audio track id (`--aid=N`). */
    audioTrack?: number
    /** Called when mpv exits (user closed the window or playback finished). */
    onExited?: (finalTime: number, duration: number, meta: MpvExitMeta) => void
}

/**
 * Plays media in an external mpv window (desktop app only) while keeping the
 * server in sync: progress events from mpv's IPC are relayed as the same
 * WebSocket heartbeat the web player sends (continuity + auto-scrobble at 85%),
 * plus periodic continuity watch-history saves for resume support.
 */
export function useMpvPlayer(options: UseMpvPlayerOptions) {
    const { path, filepath, title, mediaId, episodeNumber, audioTrack, onExited } = options
    const continuityFilepath = filepath ?? path

    const isDesktop = typeof window !== "undefined" && !!window.__isTauriDesktop__
    const [isAvailable, setIsAvailable] = useState(false)
    const [isActive, setIsActive] = useState(false)

    const wsUrl = useApiWebSocketUrl()
    const { sendJsonMessage } = useWebSocket(wsUrl)
    const { mutate: saveProgress } = useUpdateContinuityWatchHistoryItem({ background: true })

    const lastHeartbeatRef = useRef(0)
    const lastContinuitySaveRef = useRef(0)
    const lastProgressRef = useRef<{ currentTime: number; duration: number }>({ currentTime: 0, duration: 0 })
    const isActiveRef = useRef(false)
    const stopRequestedRef = useRef(false)
    const stopFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const activeSessionRef = useRef<{ mediaId?: number; episodeNumber?: number; filepath?: string } | null>(null)
    const onExitedRef = useRef(onExited)

    // Sincronizado después del commit, no en el cuerpo del render (ver usePlayerMediaSession).
    useLayoutEffect(() => {
        onExitedRef.current = onExited
    }, [onExited])

    useEffect(() => {
        if (!isDesktop) return
        let cancelled = false
        const desktopApi = window.desktop
        desktopApi?.mpv?.isAvailable?.()
            ?.then((ok) => {
                if (!cancelled) setIsAvailable(Boolean(ok))
            })
            ?.catch((err) => {
                console.warn("[MPV] Availability check failed:", err)
            })
        return () => {
            cancelled = true
        }
    }, [isDesktop])

    const saveContinuity = useCallback((currentTime: number, duration: number, override?: { mediaId?: number; episodeNumber?: number; filepath?: string }) => {
        const mId = override?.mediaId ?? mediaId
        const epNum = override?.episodeNumber ?? episodeNumber
        const fp = override?.filepath ?? continuityFilepath
        if (!mId || !epNum || currentTime <= 0) return
        saveProgress({
            options: {
                mediaId: mId,
                episodeNumber: epNum,
                currentTime,
                duration,
                filepath: fp,
                kind: "mediastream",
            },
        })
    }, [mediaId, episodeNumber, continuityFilepath, saveProgress])

    const sendHeartbeat = useCallback((currentTime: number, duration: number, mId?: number, epNum?: number) => {
        const resolvedMediaId = mId ?? mediaId
        const resolvedEp = epNum ?? episodeNumber
        if (!resolvedMediaId || resolvedEp == null || resolvedEp < 0) return
        const progress = duration > 0 ? currentTime / duration : 0
        sendJsonMessage({
            type: "native-player",
            payload: {
                eventType: "playback-heartbeat-progress",
                mediaId: resolvedMediaId,
                episodeNumber: resolvedEp,
                currentTime,
                duration,
                progress: Math.round(progress * 10000) / 10000,
            },
        })
    }, [mediaId, episodeNumber, sendJsonMessage])

    // Relay mpv progress while a session is active.
    useEffect(() => {
        const desktopApi = window.desktop
        if (!isDesktop || !desktopApi) return

        const matchesSession = (ev: Partial<MpvProgressEvent> | undefined): boolean => {
            if (!isActiveRef.current) return false
            const sess = activeSessionRef.current
            if (sess?.mediaId && ev?.mediaId && ev.mediaId !== sess.mediaId) return false
            if (sess?.episodeNumber && ev?.episodeNumber && ev.episodeNumber !== sess.episodeNumber) return false
            return true
        }

        const unsubProgress = desktopApi.on("mpv:progress", (...args: unknown[]) => {
            const ev = args[0] as MpvProgressEvent
            if (!ev || typeof ev.currentTime !== "number" || !matchesSession(ev)) return
            lastProgressRef.current = { currentTime: ev.currentTime, duration: ev.duration }

            const now = Date.now()
            if (now - lastHeartbeatRef.current >= 5000) {
                lastHeartbeatRef.current = now
                sendHeartbeat(ev.currentTime, ev.duration, mediaId ?? ev.mediaId, episodeNumber ?? ev.episodeNumber)
            }
            if (now - lastContinuitySaveRef.current >= 15000) {
                lastContinuitySaveRef.current = now
                saveContinuity(ev.currentTime, ev.duration)
            }
        })

        const unsubExited = desktopApi.on("mpv:exited", (...args: unknown[]) => {
            const ev = args[0] as MpvProgressEvent
            if (!matchesSession(ev)) return
            if (stopFallbackTimerRef.current) {
                clearTimeout(stopFallbackTimerRef.current)
                stopFallbackTimerRef.current = null
            }
            const sess = activeSessionRef.current
            const finalTime = typeof ev?.currentTime === "number" ? ev.currentTime : lastProgressRef.current.currentTime
            const duration = typeof ev?.duration === "number" ? ev.duration : lastProgressRef.current.duration
            const stopRequested = stopRequestedRef.current
            const reachedEnd = !stopRequested && duration > 0 && (finalTime >= duration - 15 || finalTime / duration >= 0.92)
            const syncedTime = reachedEnd ? duration : finalTime
            const mId = sess?.mediaId ?? mediaId ?? ev?.mediaId
            const epNum = sess?.episodeNumber ?? episodeNumber ?? ev?.episodeNumber

            saveContinuity(syncedTime, duration, { mediaId: mId, episodeNumber: epNum, filepath: sess?.filepath })
            sendHeartbeat(syncedTime, duration, mId, epNum)

            isActiveRef.current = false
            activeSessionRef.current = null
            stopRequestedRef.current = false
            setIsActive(false)
            onExitedRef.current?.(finalTime, duration, { reachedEnd, stopRequested })
        })

        const unsubInstall = desktopApi.on("mpv:install-progress", (...args: unknown[]) => {
            const ev = args[0] as MpvInstallProgressEvent
            if (!ev || typeof ev.phase !== "string") return
            if (ev.phase === "ready") {
                setIsAvailable(true)
                toast.dismiss(MPV_INSTALL_TOAST_ID)
                return
            }
            if (ev.phase === "error") {
                toast.dismiss(MPV_INSTALL_TOAST_ID)
                return
            }
            toast.loading(ev.message || `Preparando mpv… (${ev.progress}%)`, {
                id: MPV_INSTALL_TOAST_ID,
                duration: Infinity,
            })
        })

        return () => {
            unsubProgress?.()
            unsubExited?.()
            unsubInstall?.()
            if (stopFallbackTimerRef.current) {
                clearTimeout(stopFallbackTimerRef.current)
                stopFallbackTimerRef.current = null
            }
            toast.dismiss(MPV_INSTALL_TOAST_ID)
        }
    }, [isDesktop, mediaId, episodeNumber, sendHeartbeat, saveContinuity])

    const play = useCallback(async (startTime?: number, audioTrackOverride?: number) => {
        const desktopApi = window.desktop
        if (!isDesktop || !desktopApi || !path) return false
        try {
            if (stopFallbackTimerRef.current) {
                clearTimeout(stopFallbackTimerRef.current)
                stopFallbackTimerRef.current = null
            }
            lastHeartbeatRef.current = 0
            lastContinuitySaveRef.current = Date.now()
            lastProgressRef.current = { currentTime: startTime ?? 0, duration: 0 }
            stopRequestedRef.current = false
            activeSessionRef.current = { mediaId, episodeNumber, filepath: continuityFilepath }
            isActiveRef.current = true
            const resolvedAudioTrack = audioTrackOverride ?? audioTrack
            const safeTitle = title?.trim().slice(0, 200) || undefined
            await desktopApi.mpv.play({
                path,
                title: safeTitle,
                startTime,
                mediaId: mediaId ?? 0,
                episodeNumber: episodeNumber ?? 0,
                ...(resolvedAudioTrack != null ? { audioTrack: resolvedAudioTrack } : {}),
            })
            toast.dismiss(MPV_INSTALL_TOAST_ID)
            setIsActive(true)
            return true
        } catch (e) {
            isActiveRef.current = false
            activeSessionRef.current = null
            toast.dismiss(MPV_INSTALL_TOAST_ID)
            console.error("[mpv] No se pudo iniciar la reproducción:", e)
            return false
        }
    }, [isDesktop, path, title, mediaId, episodeNumber, continuityFilepath, audioTrack])

    const stop = useCallback(async () => {
        stopRequestedRef.current = true
        const desktopApi = window.desktop
        if (desktopApi?.mpv?.stop) {
            await desktopApi.mpv.stop().catch(() => {})
        }
        // Si el IPC de mpv ya cerró o falló, no dejar al usuario atrapado en MpvOverlay.
        if (isActiveRef.current && !stopFallbackTimerRef.current) {
            stopFallbackTimerRef.current = setTimeout(() => {
                stopFallbackTimerRef.current = null
                if (!isActiveRef.current) return
                const { currentTime, duration } = lastProgressRef.current
                const sess = activeSessionRef.current
                saveContinuity(currentTime, duration, sess ?? undefined)
                sendHeartbeat(currentTime, duration, sess?.mediaId, sess?.episodeNumber)
                isActiveRef.current = false
                activeSessionRef.current = null
                stopRequestedRef.current = false
                setIsActive(false)
                onExitedRef.current?.(currentTime, duration, { reachedEnd: false, stopRequested: true })
            }, 1500)
        }
    }, [saveContinuity, sendHeartbeat])

    return { isDesktop, isAvailable, isActive, play, stop }
}
