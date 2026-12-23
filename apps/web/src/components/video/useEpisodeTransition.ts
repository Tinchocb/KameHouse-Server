'use no memo'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useReducedMotion } from "@/hooks/use-reduced-motion"

export type EpisodeTransitionKind = "next-episode" | "skip-outro"
export type EpisodeTransitionPhase = "idle" | "exiting" | "loading" | "entering"

export interface EpisodeTransitionState {
    phase: EpisodeTransitionPhase
    kind: EpisodeTransitionKind | null
    exitDurationMs: number
    enterDurationMs: number
    showLoadingIndicator: boolean
}

export interface NextEpisodeTransitionOptions {
    ended?: boolean
    isAutomatic?: boolean
    completed?: boolean
    onCancel?: () => void
}

export interface OutroSkipTransitionOptions {
    onReveal?: () => void
}

export const EXIT_NEXT_MS = 380
export const EXIT_NEXT_ENDED_MS = 240
export const EXIT_NEXT_REDUCED_MS = 140
export const EXIT_NEXT_ENDED_REDUCED_MS = 100
export const ENTER_NEXT_MS = 520
export const ENTER_NEXT_REDUCED_MS = 160
export const EXIT_SKIP_MS = 240
export const EXIT_SKIP_REDUCED_MS = 100
export const ENTER_SKIP_MS = 340
export const ENTER_SKIP_REDUCED_MS = 120
export const CANCEL_RESTORE_MS = 220
export const LOADING_SPINNER_DELAY_MS = 1200
export const SEEK_WAIT_TIMEOUT_MS = 650
export const EAGER_SKIP_SEEK_TIMEOUT_MS = 700
export const PLAY_WAIT_TIMEOUT_MS = 350
export const ADVANCE_COMMIT_TIMEOUT_MS = 4500

const IDLE_STATE: EpisodeTransitionState = {
    phase: "idle",
    kind: null,
    exitDurationMs: 0,
    enterDurationMs: 0,
    showLoadingIndicator: false,
}

function trySetVideoVolume(video: HTMLVideoElement | null, value: number): void {
    if (!video) return
    const clamped = Math.max(0, Math.min(1, value))
    try {
        video.volume = clamped
    } catch {
        // Algunos entornos headless o elementos sin soporte pueden lanzar al asignar volume
    }
}

function smoothstep(t: number): number {
    const c = Math.max(0, Math.min(1, t))
    return c * c * (3 - 2 * c)
}

function setMutableRef<T>(ref: React.MutableRefObject<T> | undefined, value: T): void {
    if (ref) {
        ref.current = value
    }
}

type VideoWithFrameCallback = HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: () => void) => number
    cancelVideoFrameCallback?: (id: number) => void
}

interface UseEpisodeTransitionProps {
    videoRef: React.RefObject<HTMLVideoElement | null>
    episodeKey: string
    playableUrl: string
    status: "loading" | "ready" | "error"
    volume: number
    isMuted: boolean
    isAudioFadingRef?: React.MutableRefObject<boolean>
    onBeforeCommit?: (options?: { completed?: boolean }) => void
    onNewEpisodeReady?: () => boolean
}

export function useEpisodeTransition({
    videoRef,
    episodeKey,
    playableUrl,
    status,
    volume,
    isMuted,
    isAudioFadingRef,
    onBeforeCommit,
    onNewEpisodeReady,
}: UseEpisodeTransitionProps) {
    const reduceMotion = useReducedMotion()
    const [transition, setTransition] = useState<EpisodeTransitionState>(IDLE_STATE)

    const phaseRef = useRef<EpisodeTransitionPhase>("idle")
    const kindRef = useRef<EpisodeTransitionKind | null>(null)
    const enterDurationRef = useRef<number>(ENTER_NEXT_MS)
    const originEpisodeKeyRef = useRef<string>(episodeKey)
    const revealScheduledRef = useRef<boolean>(false)

    const commitFnRef = useRef<(() => void) | null>(null)
    const nextCompletedRef = useRef<boolean>(false)
    const onCancelRef = useRef<(() => void) | null>(null)
    const onRevealRef = useRef<(() => void) | null>(null)

    const exitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const enterTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const spinnerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const waitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const abortTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
    const rafAudioRef = useRef<number | null>(null)
    const cleanupVideoWaitRef = useRef<(() => void) | null>(null)

    const episodeKeyRef = useRef(episodeKey)
    const volumeRef = useRef(volume)
    const isMutedRef = useRef(isMuted)
    const reduceMotionRef = useRef(reduceMotion)
    const onBeforeCommitRef = useRef(onBeforeCommit)
    const onNewEpisodeReadyRef = useRef(onNewEpisodeReady)

    useLayoutEffect(() => {
        episodeKeyRef.current = episodeKey
        volumeRef.current = volume
        isMutedRef.current = isMuted
        reduceMotionRef.current = reduceMotion
        onBeforeCommitRef.current = onBeforeCommit
        onNewEpisodeReadyRef.current = onNewEpisodeReady
    }, [episodeKey, volume, isMuted, reduceMotion, onBeforeCommit, onNewEpisodeReady])

    const setAudioFading = useCallback((active: boolean) => {
        setMutableRef(isAudioFadingRef, active)
    }, [isAudioFadingRef])

    const cancelAudioRamp = useCallback(() => {
        if (rafAudioRef.current !== null && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(rafAudioRef.current)
            rafAudioRef.current = null
        }
    }, [])

    const rampVolume = useCallback((from: number, to: number, durationMs: number, onDone?: () => void) => {
        cancelAudioRamp()
        if (durationMs <= 0 || typeof requestAnimationFrame !== "function") {
            if (!isMutedRef.current) {
                trySetVideoVolume(videoRef.current, to)
            }
            onDone?.()
            return
        }
        const startTime = typeof performance !== "undefined" ? performance.now() : Date.now()
        const step = () => {
            const now = typeof performance !== "undefined" ? performance.now() : Date.now()
            const elapsed = now - startTime
            const progress = Math.min(1, Math.max(0, elapsed / durationMs))
            if (!isMutedRef.current) {
                const eased = smoothstep(progress)
                trySetVideoVolume(videoRef.current, from + (to - from) * eased)
            }
            if (progress < 1) {
                rafAudioRef.current = requestAnimationFrame(step)
            } else {
                rafAudioRef.current = null
                if (!isMutedRef.current) {
                    trySetVideoVolume(videoRef.current, to)
                }
                onDone?.()
            }
        }
        rafAudioRef.current = requestAnimationFrame(step)
    }, [cancelAudioRamp, videoRef])

    const clearFlowTimers = useCallback(() => {
        if (exitTimerRef.current !== null) {
            clearTimeout(exitTimerRef.current)
            exitTimerRef.current = null
        }
        if (enterTimerRef.current !== null) {
            clearTimeout(enterTimerRef.current)
            enterTimerRef.current = null
        }
        if (spinnerTimerRef.current !== null) {
            clearTimeout(spinnerTimerRef.current)
            spinnerTimerRef.current = null
        }
        if (waitTimerRef.current !== null) {
            clearTimeout(waitTimerRef.current)
            waitTimerRef.current = null
        }
        if (abortTimerRef.current !== null) {
            clearTimeout(abortTimerRef.current)
            abortTimerRef.current = null
        }
        if (cleanupVideoWaitRef.current) {
            cleanupVideoWaitRef.current()
            cleanupVideoWaitRef.current = null
        }
    }, [])

    const resetToIdle = useCallback((restoreAudio = false) => {
        clearFlowTimers()
        cancelAudioRamp()
        revealScheduledRef.current = false
        commitFnRef.current = null
        nextCompletedRef.current = false
        onCancelRef.current = null
        onRevealRef.current = null
        phaseRef.current = "idle"
        kindRef.current = null
        if (restoreAudio && !isMutedRef.current) {
            trySetVideoVolume(videoRef.current, volumeRef.current)
        }
        setAudioFading(false)
        setTransition(IDLE_STATE)
    }, [clearFlowTimers, cancelAudioRamp, videoRef, setAudioFading])

    const beginEnter = useCallback((kind: EpisodeTransitionKind, enterDurationMs: number, onReveal?: () => void) => {
        if (phaseRef.current !== "loading" && phaseRef.current !== "exiting") return
        if (spinnerTimerRef.current !== null) {
            clearTimeout(spinnerTimerRef.current)
            spinnerTimerRef.current = null
        }
        if (abortTimerRef.current !== null) {
            clearTimeout(abortTimerRef.current)
            abortTimerRef.current = null
        }
        if (waitTimerRef.current !== null) {
            clearTimeout(waitTimerRef.current)
            waitTimerRef.current = null
        }
        if (cleanupVideoWaitRef.current) {
            cleanupVideoWaitRef.current()
            cleanupVideoWaitRef.current = null
        }

        phaseRef.current = "entering"
        setTransition((prev) => ({
            ...prev,
            phase: "entering",
            kind,
            showLoadingIndicator: false,
        }))

        onReveal?.()

        const targetVolume = volumeRef.current
        if (!isMutedRef.current) {
            trySetVideoVolume(videoRef.current, 0)
        }
        const audioFadeInMs = reduceMotionRef.current
            ? Math.min(enterDurationMs, 120)
            : Math.round(enterDurationMs * 0.85)
        rampVolume(0, targetVolume, audioFadeInMs)

        enterTimerRef.current = setTimeout(() => {
            enterTimerRef.current = null
            cancelAudioRamp()
            if (!isMutedRef.current) {
                trySetVideoVolume(videoRef.current, volumeRef.current)
            }
            revealScheduledRef.current = false
            commitFnRef.current = null
            onCancelRef.current = null
            onRevealRef.current = null
            phaseRef.current = "idle"
            kindRef.current = null
            setAudioFading(false)
            setTransition(IDLE_STATE)
        }, enterDurationMs)
    }, [cancelAudioRamp, rampVolume, videoRef, setAudioFading])

    const executeNextCommit = useCallback(() => {
        if (phaseRef.current !== "exiting" || kindRef.current !== "next-episode") return
        if (exitTimerRef.current !== null) {
            clearTimeout(exitTimerRef.current)
            exitTimerRef.current = null
        }
        cancelAudioRamp()
        if (!isMutedRef.current) {
            trySetVideoVolume(videoRef.current, 0)
        }

        const completed = nextCompletedRef.current
        nextCompletedRef.current = false
        onBeforeCommitRef.current?.(completed ? { completed: true } : undefined)
        originEpisodeKeyRef.current = episodeKeyRef.current
        revealScheduledRef.current = false
        phaseRef.current = "loading"

        setTransition((prev) => ({
            ...prev,
            phase: "loading",
            showLoadingIndicator: false,
        }))

        const commit = commitFnRef.current
        commitFnRef.current = null
        commit?.()

        spinnerTimerRef.current = setTimeout(() => {
            spinnerTimerRef.current = null
            if (phaseRef.current === "loading") {
                setTransition((prev) => (prev.phase === "loading" ? { ...prev, showLoadingIndicator: true } : prev))
            }
        }, LOADING_SPINNER_DELAY_MS)

        abortTimerRef.current = setTimeout(() => {
            abortTimerRef.current = null
            if (phaseRef.current === "loading" && episodeKeyRef.current === originEpisodeKeyRef.current) {
                resetToIdle(true)
            }
        }, ADVANCE_COMMIT_TIMEOUT_MS)
    }, [cancelAudioRamp, videoRef, resetToIdle])

    const executeOutroCommit = useCallback(() => {
        if (phaseRef.current !== "exiting" || kindRef.current !== "skip-outro") return
        if (exitTimerRef.current !== null) {
            clearTimeout(exitTimerRef.current)
            exitTimerRef.current = null
        }
        cancelAudioRamp()
        if (!isMutedRef.current) {
            trySetVideoVolume(videoRef.current, 0)
        }

        phaseRef.current = "loading"
        setTransition((prev) => ({
            ...prev,
            phase: "loading",
            showLoadingIndicator: false,
        }))

        const video = videoRef.current
        const enterMs = enterDurationRef.current
        const onReveal = onRevealRef.current ?? undefined
        onRevealRef.current = null

        let finished = false
        const done = () => {
            if (finished) return
            finished = true
            if (waitTimerRef.current !== null) {
                clearTimeout(waitTimerRef.current)
                waitTimerRef.current = null
            }
            if (cleanupVideoWaitRef.current) {
                cleanupVideoWaitRef.current()
                cleanupVideoWaitRef.current = null
            }
            beginEnter("skip-outro", enterMs, onReveal)
        }

        if (video) {
            const onSeeked = () => done()
            video.addEventListener("seeked", onSeeked, { once: true })
            cleanupVideoWaitRef.current = () => video.removeEventListener("seeked", onSeeked)
            waitTimerRef.current = setTimeout(done, SEEK_WAIT_TIMEOUT_MS)
        }

        const commit = commitFnRef.current
        commitFnRef.current = null
        commit?.()

        if (!video) {
            done()
        }
    }, [cancelAudioRamp, videoRef, beginEnter])

    const requestNextEpisodeTransition = useCallback((commit: () => void, options?: NextEpisodeTransitionOptions): boolean => {
        if (phaseRef.current !== "idle") return false

        const reduced = reduceMotionRef.current
        const exitDurationMs = options?.ended
            ? (reduced ? EXIT_NEXT_ENDED_REDUCED_MS : EXIT_NEXT_ENDED_MS)
            : (reduced ? EXIT_NEXT_REDUCED_MS : EXIT_NEXT_MS)
        const enterDurationMs = reduced ? ENTER_NEXT_REDUCED_MS : ENTER_NEXT_MS

        clearFlowTimers()
        setAudioFading(true)
        phaseRef.current = "exiting"
        kindRef.current = "next-episode"
        enterDurationRef.current = enterDurationMs
        originEpisodeKeyRef.current = episodeKeyRef.current
        revealScheduledRef.current = false
        commitFnRef.current = commit
        nextCompletedRef.current = Boolean(options?.completed || options?.ended)
        onCancelRef.current = options?.onCancel ?? null
        onRevealRef.current = null

        setTransition({
            phase: "exiting",
            kind: "next-episode",
            exitDurationMs,
            enterDurationMs,
            showLoadingIndicator: false,
        })

        const video = videoRef.current
        const startVol = video && !isMutedRef.current ? video.volume : volumeRef.current
        if (exitDurationMs <= 0) {
            executeNextCommit()
            return true
        }
        rampVolume(startVol, 0, exitDurationMs)
        exitTimerRef.current = setTimeout(executeNextCommit, exitDurationMs)
        return true
    }, [clearFlowTimers, setAudioFading, videoRef, rampVolume, executeNextCommit])

    const requestOutroSkipTransition = useCallback((commit: () => void, options?: OutroSkipTransitionOptions): boolean => {
        if (phaseRef.current !== "idle") return false

        const reduced = reduceMotionRef.current
        const exitDurationMs = reduced ? EXIT_SKIP_REDUCED_MS : EXIT_SKIP_MS
        const enterDurationMs = reduced ? ENTER_SKIP_REDUCED_MS : ENTER_SKIP_MS

        clearFlowTimers()
        setAudioFading(true)
        phaseRef.current = "exiting"
        kindRef.current = "skip-outro"
        enterDurationRef.current = enterDurationMs
        revealScheduledRef.current = false
        commitFnRef.current = commit
        onCancelRef.current = null
        onRevealRef.current = options?.onReveal ?? null

        setTransition({
            phase: "exiting",
            kind: "skip-outro",
            exitDurationMs,
            enterDurationMs,
            showLoadingIndicator: false,
        })

        const video = videoRef.current
        const startVol = video && !isMutedRef.current ? video.volume : volumeRef.current
        rampVolume(startVol, 0, exitDurationMs)

        exitTimerRef.current = setTimeout(executeOutroCommit, exitDurationMs)
        return true
    }, [clearFlowTimers, setAudioFading, videoRef, rampVolume, executeOutroCommit])

    const cancelTransition = useCallback(() => {
        if (phaseRef.current !== "exiting") return
        clearFlowTimers()
        cancelAudioRamp()

        const onCancel = onCancelRef.current
        commitFnRef.current = null
        nextCompletedRef.current = false
        onCancelRef.current = null
        onRevealRef.current = null
        revealScheduledRef.current = false
        phaseRef.current = "idle"
        kindRef.current = null
        setTransition(IDLE_STATE)

        onCancel?.()

        const video = videoRef.current
        const currentVol = video && !isMutedRef.current ? video.volume : 0
        const targetVol = volumeRef.current
        const restoreMs = reduceMotionRef.current ? 0 : CANCEL_RESTORE_MS
        rampVolume(currentVol, targetVol, restoreMs, () => {
            if (phaseRef.current === "idle") {
                setAudioFading(false)
            }
        })
    }, [clearFlowTimers, cancelAudioRamp, videoRef, rampVolume, setAudioFading])

    // Re-silence new stream URL while loading so the incoming episode doesn't pop before fade-in
    useEffect(() => {
        if (phaseRef.current === "loading" && !isMutedRef.current) {
            trySetVideoVolume(videoRef.current, 0)
        }
    }, [playableUrl, videoRef])

    // Cancel safety abort timeout as soon as the episode actually changes
    useEffect(() => {
        if (phaseRef.current === "loading" && kindRef.current === "next-episode" && episodeKey !== originEpisodeKeyRef.current) {
            if (abortTimerRef.current !== null) {
                clearTimeout(abortTimerRef.current)
                abortTimerRef.current = null
            }
        }
    }, [episodeKey])

    // Abort transition immediately on playback error so LoadingErrorOverlay is visible
    useEffect(() => {
        if (status === "error" && phaseRef.current !== "idle") {
            const timer = setTimeout(() => {
                if (phaseRef.current !== "idle") {
                    resetToIdle(true)
                }
            }, 0)
            return () => clearTimeout(timer)
        }
    }, [status, resetToIdle])

    // Reveal incoming episode once episodeKey updated, playableUrl is non-empty, and status is ready
    useEffect(() => {
        if (transition.phase !== "loading" || transition.kind !== "next-episode") return
        if (episodeKey === originEpisodeKeyRef.current || !playableUrl || status !== "ready") return
        if (revealScheduledRef.current) return

        revealScheduledRef.current = true
        if (!isMutedRef.current) {
            trySetVideoVolume(videoRef.current, 0)
        }

        const enterMs = enterDurationRef.current
        const video = videoRef.current
        let finished = false
        const reveal = () => {
            if (finished) return
            finished = true
            beginEnter("next-episode", enterMs)
        }

        const didEagerSkip = onNewEpisodeReadyRef.current?.() ?? false

        if ((didEagerSkip || video?.seeking) && video) {
            const onSeeked = () => reveal()
            video.addEventListener("seeked", onSeeked, { once: true })
            cleanupVideoWaitRef.current = () => video.removeEventListener("seeked", onSeeked)
            waitTimerRef.current = setTimeout(reveal, EAGER_SKIP_SEEK_TIMEOUT_MS)
            return
        }

        if (video) {
            if (!video.paused && video.readyState >= 2) {
                const videoWithFrame = video as VideoWithFrameCallback
                if (typeof videoWithFrame.requestVideoFrameCallback === "function") {
                    const cbId = videoWithFrame.requestVideoFrameCallback(() => reveal())
                    cleanupVideoWaitRef.current = () => videoWithFrame.cancelVideoFrameCallback?.(cbId)
                    waitTimerRef.current = setTimeout(reveal, 120)
                } else if (typeof requestAnimationFrame === "function") {
                    let frameId2 = 0
                    const frameId1 = requestAnimationFrame(() => {
                        frameId2 = requestAnimationFrame(() => reveal())
                    })
                    cleanupVideoWaitRef.current = () => {
                        cancelAnimationFrame(frameId1)
                        if (frameId2) cancelAnimationFrame(frameId2)
                    }
                } else {
                    waitTimerRef.current = setTimeout(reveal, 0)
                }
                return
            }
            const onPlaying = () => reveal()
            video.addEventListener("playing", onPlaying, { once: true })
            cleanupVideoWaitRef.current = () => video.removeEventListener("playing", onPlaying)
            waitTimerRef.current = setTimeout(reveal, PLAY_WAIT_TIMEOUT_MS)
            return
        }

        waitTimerRef.current = setTimeout(reveal, 0)
    }, [transition.phase, transition.kind, episodeKey, playableUrl, status, videoRef, beginEnter])

    // Cleanup on unmount
    useEffect(() => {
        const video = videoRef.current
        return () => {
            clearFlowTimers()
            cancelAudioRamp()
            setMutableRef(isAudioFadingRef, false)
            if (!isMutedRef.current) {
                trySetVideoVolume(video, volumeRef.current)
            }
        }
    }, [clearFlowTimers, cancelAudioRamp, isAudioFadingRef, videoRef])

    return {
        transition,
        phaseRef,
        requestNextEpisodeTransition,
        requestOutroSkipTransition,
        cancelTransition,
    }
}
