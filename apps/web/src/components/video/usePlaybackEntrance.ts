import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { useReducedMotion } from "@/hooks/use-reduced-motion"

export type PlaybackEntrancePhase = "loading" | "revealing" | "done"

export interface PlaybackEntranceState {
    phase: PlaybackEntrancePhase
    showLoadingIndicator: boolean
    revealDurationMs: number
}

export const ENTRANCE_MIN_HOLD_MS = 420
export const ENTRANCE_REVEAL_MS = 600
export const ENTRANCE_REVEAL_REDUCED_MS = 160
export const ENTRANCE_SPINNER_DELAY_MS = 550

type VideoWithFrameCallback = HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: () => void) => number
    cancelVideoFrameCallback?: (id: number) => void
}

interface UsePlaybackEntranceProps {
    status: "loading" | "ready" | "error"
    episodeTransitionActive: boolean
    videoRef?: React.RefObject<HTMLVideoElement | null>
    onBeforeReveal?: () => boolean
}

/**
 * Gobierna la cortina cinematográfica de apertura al lanzar un episodio o película.
 * Se ejecuta una sola vez por montaje de PlayerUI (los cambios de episodio posteriores
 * pertenecen a `useEpisodeTransition`).
 */
export function usePlaybackEntrance({
    status,
    episodeTransitionActive,
    videoRef,
    onBeforeReveal,
}: UsePlaybackEntranceProps): PlaybackEntranceState {
    const reduceMotion = useReducedMotion()
    const [phase, setPhase] = useState<PlaybackEntrancePhase>("loading")
    const [showLoadingIndicator, setShowLoadingIndicator] = useState(false)

    const mountedAtRef = useRef<number | null>(null)
    const onBeforeRevealRef = useRef(onBeforeReveal)
    useLayoutEffect(() => {
        onBeforeRevealRef.current = onBeforeReveal
    }, [onBeforeReveal])
    const spinnerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const waitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const cleanupVideoWaitRef = useRef<(() => void) | null>(null)

    const revealDurationMs = reduceMotion ? ENTRANCE_REVEAL_REDUCED_MS : ENTRANCE_REVEAL_MS
    const effectivePhase: PlaybackEntrancePhase =
        status === "error" || episodeTransitionActive ? "done" : phase

    useEffect(() => {
        if (mountedAtRef.current === null) {
            mountedAtRef.current = Date.now()
        }
        return () => {
            if (spinnerTimerRef.current !== null) {
                clearTimeout(spinnerTimerRef.current)
                spinnerTimerRef.current = null
            }
            if (holdTimerRef.current !== null) {
                clearTimeout(holdTimerRef.current)
                holdTimerRef.current = null
            }
            if (revealTimerRef.current !== null) {
                clearTimeout(revealTimerRef.current)
                revealTimerRef.current = null
            }
            if (waitTimerRef.current !== null) {
                clearTimeout(waitTimerRef.current)
                waitTimerRef.current = null
            }
            if (cleanupVideoWaitRef.current) {
                cleanupVideoWaitRef.current()
                cleanupVideoWaitRef.current = null
            }
        }
    }, [])

    useEffect(() => {
        if (!episodeTransitionActive && status !== "error") return
        if (phase === "done") return

        if (spinnerTimerRef.current !== null) {
            clearTimeout(spinnerTimerRef.current)
            spinnerTimerRef.current = null
        }
        if (holdTimerRef.current !== null) {
            clearTimeout(holdTimerRef.current)
            holdTimerRef.current = null
        }
        if (revealTimerRef.current !== null) {
            clearTimeout(revealTimerRef.current)
            revealTimerRef.current = null
        }
        if (waitTimerRef.current !== null) {
            clearTimeout(waitTimerRef.current)
            waitTimerRef.current = null
        }
        if (cleanupVideoWaitRef.current) {
            cleanupVideoWaitRef.current()
            cleanupVideoWaitRef.current = null
        }

        const timer = setTimeout(() => {
            setShowLoadingIndicator(false)
            setPhase("done")
        }, 0)
        return () => clearTimeout(timer)
    }, [status, episodeTransitionActive, phase])

    useEffect(() => {
        if (phase !== "loading" || status === "error" || episodeTransitionActive) return

        const mountedAt = mountedAtRef.current ?? Date.now()

        if (status === "loading") {
            if (holdTimerRef.current !== null) {
                clearTimeout(holdTimerRef.current)
                holdTimerRef.current = null
            }
            if (waitTimerRef.current !== null) {
                clearTimeout(waitTimerRef.current)
                waitTimerRef.current = null
            }
            if (cleanupVideoWaitRef.current) {
                cleanupVideoWaitRef.current()
                cleanupVideoWaitRef.current = null
            }
            const elapsed = Date.now() - mountedAt
            const remainingSpinner = Math.max(0, ENTRANCE_SPINNER_DELAY_MS - elapsed)
            const timer = setTimeout(() => {
                spinnerTimerRef.current = null
                setShowLoadingIndicator(true)
            }, remainingSpinner)
            spinnerTimerRef.current = timer
            return () => {
                clearTimeout(timer)
                if (spinnerTimerRef.current === timer) {
                    spinnerTimerRef.current = null
                }
            }
        }

        if (spinnerTimerRef.current !== null) {
            clearTimeout(spinnerTimerRef.current)
            spinnerTimerRef.current = null
        }

        const elapsed = Date.now() - mountedAt
        const minHold = reduceMotion ? 0 : ENTRANCE_MIN_HOLD_MS
        const remainingHold = Math.max(0, minHold - elapsed)

        let revealed = false
        const clearWaiters = () => {
            if (waitTimerRef.current !== null) {
                clearTimeout(waitTimerRef.current)
                waitTimerRef.current = null
            }
            if (cleanupVideoWaitRef.current) {
                cleanupVideoWaitRef.current()
                cleanupVideoWaitRef.current = null
            }
        }
        const startReveal = () => {
            if (revealed) return
            revealed = true
            clearWaiters()
            setShowLoadingIndicator(false)
            setPhase("revealing")
        }

        const timer = setTimeout(() => {
            holdTimerRef.current = null
            const video = videoRef?.current
            const didEagerSkip = onBeforeRevealRef.current?.() ?? false
            if (!video) {
                startReveal()
                return
            }

            if (didEagerSkip || video.seeking) {
                const onSeeked = () => startReveal()
                video.addEventListener("seeked", onSeeked, { once: true })
                cleanupVideoWaitRef.current = () => video.removeEventListener("seeked", onSeeked)
                waitTimerRef.current = setTimeout(startReveal, 700)
                return
            }

            if (!video.paused && video.readyState >= 2) {
                const videoWithFrame = video as VideoWithFrameCallback
                if (typeof videoWithFrame.requestVideoFrameCallback === "function") {
                    const cbId = videoWithFrame.requestVideoFrameCallback(() => startReveal())
                    cleanupVideoWaitRef.current = () => videoWithFrame.cancelVideoFrameCallback?.(cbId)
                    waitTimerRef.current = setTimeout(startReveal, 120)
                } else if (typeof requestAnimationFrame === "function") {
                    let frameId2 = 0
                    const frameId1 = requestAnimationFrame(() => {
                        frameId2 = requestAnimationFrame(() => startReveal())
                    })
                    cleanupVideoWaitRef.current = () => {
                        cancelAnimationFrame(frameId1)
                        if (frameId2) cancelAnimationFrame(frameId2)
                    }
                } else {
                    startReveal()
                }
                return
            }

            const onPlaying = () => startReveal()
            video.addEventListener("playing", onPlaying, { once: true })
            cleanupVideoWaitRef.current = () => video.removeEventListener("playing", onPlaying)
            waitTimerRef.current = setTimeout(startReveal, 350)
        }, remainingHold)
        holdTimerRef.current = timer

        return () => {
            clearTimeout(timer)
            if (holdTimerRef.current === timer) {
                holdTimerRef.current = null
            }
            clearWaiters()
        }
    }, [phase, status, episodeTransitionActive, reduceMotion, videoRef])

    useEffect(() => {
        if (phase !== "revealing") return
        const timer = setTimeout(() => {
            revealTimerRef.current = null
            setPhase("done")
        }, revealDurationMs)
        revealTimerRef.current = timer
        return () => {
            clearTimeout(timer)
            if (revealTimerRef.current === timer) {
                revealTimerRef.current = null
            }
        }
    }, [phase, revealDurationMs])

    return {
        phase: effectivePhase,
        showLoadingIndicator: effectivePhase === "loading" && showLoadingIndicator,
        revealDurationMs,
    }
}
