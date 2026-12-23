import { useEffect, Suspense, lazy, useState, useRef, useCallback, startTransition, createElement } from "react"
import { createPortal } from "react-dom"
import { m } from "framer-motion"
import { cn } from "@/components/ui/core/styling"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { useIsMinimalistMode } from "@/lib/theme/use-classic-mode"
import { useUIStore } from "@/lib/store"
import { PlayerErrorBoundary } from "./player-error-boundary"
import { formatPlaybackEntranceMeta, type PlaybackEntranceMetaInput } from "./player-overlays"
import { PLAYER_EYEBROW } from "./player-theme"
import { exitPlaybackFullscreen, isPlaybackFullscreen, requestPlaybackFullscreen } from "./playback-fullscreen"
import { getPrewarmedOrchestrator } from "./prewarm"

export type VideoPlayerProps = {
    streamUrl: string
    streamType?: "local" | "online" | "direct" | "transcode" | "optimized"
    title?: string
    episodeLabel?: string
    onClose: () => void
    onNextEpisode?: () => void
    hasNextEpisode?: boolean
    onPreviousEpisode?: () => void
    hasPreviousEpisode?: boolean
    mediaId?: number
    episodeNumber?: number
    /** Segundo desde el que arranca (lo decide la ficha: "Continuar viendo"). */
    initialProgressSeconds?: number
    /** True mientras la consulta de continuidad inicial sigue en vuelo (evita saltar a autoStartOffset antes de saber si hay resume). */
    isInitialProgressPending?: boolean
    malId?: number | null
    /** Media format ("TV", "MOVIE", "OVA", etc.) — passed to player core to control fallback skip window */
    mediaFormat?: string | null
    episodes?: {
        title?: string
        episodeNumber: number
        absoluteEpisodeNumber?: number
        thumbnail?: string
        watched?: boolean
    }[]
    onSelectEpisode?: (episodeNumber: number) => void
    nextStreamUrl?: string
    nextEpisodeTitle?: string
    nextEpisodeNumber?: number
    nextEpisodeImage?: string
    nextMediaId?: number
    nextMalId?: number | null
    nextMediaFormat?: string | null
    /** Incrementar para reiniciar el episodio actual (ej. repetir uno) sin desmontar el reproductor. */
    replayNonce?: number
    momentKey?: string
    momentTitle?: string
}

const PLAYER_OPEN_EASE = [0.4, 0, 0.2, 1] as const
const PLAYER_CLOSE_EASE = [0.37, 0, 0.63, 1] as const
const PLAYER_OPEN_DURATION_S = 0.38
const PLAYER_CLOSE_DURATION_MS = 340
const PLAYER_CLOSE_AUDIO_MS = 260
const PLAYER_CLOSE_FULLSCREEN_DELAY_MS = 60

function smoothstep(t: number): number {
    const c = Math.max(0, Math.min(1, t))
    return c * c * (3 - 2 * c)
}

function PlayerLoadingScreen({
    title,
    episodeLabel,
    episodeNumber,
    mediaFormat,
    momentTitle,
}: PlaybackEntranceMetaInput) {
    const isMinimalist = useIsMinimalistMode()
    const { eyebrow, heading, subtitle } = formatPlaybackEntranceMeta({
        title,
        episodeLabel,
        episodeNumber,
        mediaFormat,
        momentTitle,
    })
    return (
        <div className="fixed inset-0 z-player bg-black w-screen h-dvh flex flex-col items-center justify-center px-6 text-center select-none">
            {!isMinimalist && (
                <div
                    aria-hidden
                    className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_center,color-mix(in_srgb,var(--brand-accent-hex)_10%,transparent)_0%,transparent_65%)]"
                />
            )}
            <div className="relative flex flex-col items-center text-center max-w-lg">
                <span className={cn(PLAYER_EYEBROW, "uppercase tracking-[0.18em] tabular-nums")}>
                    {eyebrow}
                </span>
                <h2 className="font-display text-xl sm:text-3xl font-semibold text-label-1 tracking-tight text-balance mt-2 max-w-lg">
                    {heading}
                </h2>
                {subtitle && (
                    <p className="text-sm text-label-2 mt-1.5">
                        {subtitle}
                    </p>
                )}
                <div className="w-28 h-0.5 rounded-full bg-white/15 overflow-hidden mt-5" aria-hidden />
            </div>
        </div>
    )
}

const VideoPlayerOrchestrator = lazy(() =>
    import("./player-orchestrator").then((m) => ({ default: m.VideoPlayerOrchestrator }))
)

function ResolvedOrchestrator(props: VideoPlayerProps & { playableUrl?: string }) {
    const Prewarmed = getPrewarmedOrchestrator()
    const Component = Prewarmed ?? VideoPlayerOrchestrator
    return createElement(Component, props)
}

export function VideoPlayer(props: VideoPlayerProps) {
    const setVideoActive = useUIStore(state => state.setVideoActive)
    const reduceMotion = useReducedMotion()
    const [isClosing, setIsClosing] = useState(false)
    const [closeDelayMs, setCloseDelayMs] = useState(0)
    // Primer cuadro: solo la carcasa liviana (pantalla de carga). El orquestador (player-core,
    // hls, jassub…) se monta después en una transición interrumpible: montarlo dentro del
    // flushSync de la View Transition congelaba la pantalla al pulsar reproducir.
    const [shellPainted, setShellPainted] = useState(false)
    const portalRef = useRef<HTMLDivElement>(null)
    const closingRef = useRef(false)
    const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const closeAudioRafRef = useRef<number | null>(null)
    const onCloseRef = useRef(props.onClose)

    useEffect(() => {
        let raf2 = 0
        const raf1 = requestAnimationFrame(() => {
            raf2 = requestAnimationFrame(() => {
                startTransition(() => setShellPainted(true))
            })
        })
        return () => {
            cancelAnimationFrame(raf1)
            cancelAnimationFrame(raf2)
        }
    }, [])

    useEffect(() => {
        onCloseRef.current = props.onClose
    }, [props.onClose])

    useEffect(() => {
        return () => {
            if (closeTimerRef.current !== null) {
                clearTimeout(closeTimerRef.current)
                closeTimerRef.current = null
            }
            if (closeAudioRafRef.current !== null && typeof cancelAnimationFrame === "function") {
                cancelAnimationFrame(closeAudioRafRef.current)
                closeAudioRafRef.current = null
            }
        }
    }, [])

    const handleClose = useCallback(() => {
        if (closingRef.current) return
        closingRef.current = true
        const video = portalRef.current?.querySelector("video") ?? null

        if (reduceMotion) {
            try {
                video?.pause()
            } catch {}
            exitPlaybackFullscreen()
            onCloseRef.current()
            return
        }

        const wasFullscreen = isPlaybackFullscreen()
        exitPlaybackFullscreen()
        const delayMs = wasFullscreen ? PLAYER_CLOSE_FULLSCREEN_DELAY_MS : 0
        setCloseDelayMs(delayMs)
        setIsClosing(true)

        if (video && !video.paused) {
            if (!video.muted && typeof requestAnimationFrame === "function") {
                const startVol = video.volume
                const startTime = typeof performance !== "undefined" ? performance.now() : Date.now()
                const step = () => {
                    const now = typeof performance !== "undefined" ? performance.now() : Date.now()
                    const progress = Math.min(1, Math.max(0, (now - startTime) / PLAYER_CLOSE_AUDIO_MS))
                    try {
                        video.volume = Math.max(0, Math.min(1, startVol * (1 - smoothstep(progress))))
                    } catch {}
                    if (progress < 1) {
                        closeAudioRafRef.current = requestAnimationFrame(step)
                    } else {
                        closeAudioRafRef.current = null
                        try {
                            video.pause()
                        } catch {}
                    }
                }
                closeAudioRafRef.current = requestAnimationFrame(step)
            } else {
                try {
                    video.pause()
                } catch {}
            }
        }

        closeTimerRef.current = setTimeout(() => {
            closeTimerRef.current = null
            onCloseRef.current()
        }, PLAYER_CLOSE_DURATION_MS + delayMs)
    }, [reduceMotion])

    useEffect(() => {
        // Respaldo al montar (el disparo principal ocurre de forma síncrona en el gesto de reproducción).
        requestPlaybackFullscreen()

        // Try lock screen orientation to landscape
        try {
            const screenAny = window.screen as Screen & { orientation?: { lock?: (o: string) => Promise<void>; unlock?: () => void } }
            if (screenAny && screenAny.orientation && screenAny.orientation.lock) {
                screenAny.orientation.lock("landscape").catch((err: unknown) => {
                    console.warn("Orientation lock failed:", err)
                })
            }
        } catch (err) {
            console.warn("Orientation lock error:", err)
        }

        setVideoActive(true)

        return () => {
            setVideoActive(false)
            // Unlock screen orientation
            try {
                const screenAny = window.screen as Screen & { orientation?: { lock?: (o: string) => Promise<void>; unlock?: () => void } }
                if (screenAny && screenAny.orientation && screenAny.orientation.unlock) {
                    screenAny.orientation.unlock()
                }
            } catch (err) {
                console.warn("Orientation unlock error:", err)
            }
            // Attempt to exit fullscreen when closing player
            exitPlaybackFullscreen()
        }
    }, [setVideoActive])
    // El player es un portal a pantalla completa: la página de atrás seguía en el árbol de
    // accesibilidad y con Tab se llegaba a sus controles (nav, botones) sin verlos. `inert`
    // en #root la saca del foco y de los lectores de pantalla; el player vive fuera de #root.
    // Al cerrar, el foco vuelve al control que lo abrió.
    useEffect(() => {
        const root = document.getElementById("root")
        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
        root?.setAttribute("inert", "")
        return () => {
            root?.removeAttribute("inert")
            if (opener?.isConnected) opener.focus({ preventScroll: true })
        }
    }, [])

    const isLocal = Boolean(props.streamUrl) && props.streamType !== "online"

    const playerContent = isLocal ? (
        <ResolvedOrchestrator {...props} onClose={handleClose} />
    ) : (
        <ResolvedOrchestrator
            {...props}
            onClose={handleClose}
            playableUrl={props.streamUrl}
        />
    )

    if (typeof document === "undefined") {
        return null
    }

    const loadingScreen = (
        <PlayerLoadingScreen
            title={props.title}
            episodeLabel={props.episodeLabel}
            episodeNumber={props.episodeNumber}
            mediaFormat={props.mediaFormat}
            momentTitle={props.momentTitle}
        />
    )

    return createPortal(
        <PlayerErrorBoundary label="El reproductor" onClose={handleClose}>
            <m.div
                ref={portalRef}
                data-player-transition={isClosing ? "exiting" : "entered"}
                initial={{ opacity: 0 }}
                animate={isClosing ? { opacity: 0 } : { opacity: 1 }}
                transition={{
                    delay: isClosing && !reduceMotion ? closeDelayMs / 1000 : 0,
                    duration: reduceMotion ? 0.12 : isClosing ? PLAYER_CLOSE_DURATION_MS / 1000 : PLAYER_OPEN_DURATION_S,
                    ease: isClosing ? PLAYER_CLOSE_EASE : PLAYER_OPEN_EASE,
                }}
                className={cn(
                    "fixed inset-0 z-player bg-black origin-center",
                    isClosing && "pointer-events-none",
                )}
            >
                <Suspense fallback={loadingScreen}>
                    {shellPainted ? playerContent : loadingScreen}
                </Suspense>
            </m.div>
        </PlayerErrorBoundary>,
        document.body
    )
}

