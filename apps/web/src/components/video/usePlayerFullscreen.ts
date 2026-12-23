import React, { useState, useEffect, useCallback } from "react"
import {
    exitPlaybackFullscreen,
    isPlaybackFullscreen,
    requestPlaybackFullscreen,
} from "./playback-fullscreen"

type WebkitVideo = HTMLVideoElement & { webkitEnterFullscreen?: () => void }

type UsePlayerFullscreenOptions = {
    containerRef: React.RefObject<HTMLDivElement | null>
    videoRef: React.RefObject<HTMLVideoElement | null>
    /** Refleja el estado en el store global (oculta la navbar, etc.). */
    setGlobalFullscreen: (isFs: boolean) => void
}

/**
 * Pantalla completa del reproductor. Escucha tanto la Fullscreen API del
 * navegador como el evento de ventana de Tauri (F11 / botón del sistema), y al
 * desmontar sale de pantalla completa y limpia el flag global.
 */
export function usePlayerFullscreen({ containerRef, videoRef, setGlobalFullscreen }: UsePlayerFullscreenOptions) {
    const [isFullscreen, setIsFullscreen] = useState(false)

    const toggleFullscreen = useCallback(() => {
        const container = containerRef.current
        const video = videoRef.current as WebkitVideo | null
        if (!container) return

        if (!isPlaybackFullscreen()) {
            const webkitContainer = container as HTMLElement & { webkitRequestFullscreen?: () => void }
            if (typeof container.requestFullscreen === "function" || typeof webkitContainer.webkitRequestFullscreen === "function") {
                requestPlaybackFullscreen(container)
                setIsFullscreen(true)
            } else if (video?.webkitEnterFullscreen) {
                try {
                    video.webkitEnterFullscreen()
                    setIsFullscreen(true)
                } catch (err) {
                    console.error("webkitEnterFullscreen error:", err)
                }
            }
        } else {
            exitPlaybackFullscreen()
            setIsFullscreen(false)
        }
    }, [containerRef, videoRef])

    useEffect(() => {
        const handleFullscreenChange = () => {
            const isFs = isPlaybackFullscreen()
            setIsFullscreen(isFs)
            setGlobalFullscreen(isFs)
        }
        document.addEventListener("fullscreenchange", handleFullscreenChange)
        document.addEventListener("webkitfullscreenchange", handleFullscreenChange)
        // VideoPlayer entra a pantalla completa al montar y este hook carga después (lazy):
        // sin sincronizar acá se perdía ese evento y el botón/atajo F quedaba un paso desfasado.
        handleFullscreenChange()
        return () => {
            document.removeEventListener("fullscreenchange", handleFullscreenChange)
            document.removeEventListener("webkitfullscreenchange", handleFullscreenChange)
            setGlobalFullscreen(false)
            exitPlaybackFullscreen()
        }
    }, [setGlobalFullscreen])

    useEffect(() => {
        const desktopApi = window.desktop
        if (!desktopApi) return

        const unsub = desktopApi.on("window:fullscreen", (...args: unknown[]) => {
            const isFs = args[0] as boolean
            setIsFullscreen(isFs)
            setGlobalFullscreen(isFs)
        })

        return () => {
            unsub?.()
        }
    }, [setGlobalFullscreen])

    return { isFullscreen, toggleFullscreen }
}
