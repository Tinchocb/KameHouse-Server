import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
    type AspectRatioMode,
    FULL_FRAME_BOUNDS,
    type NormalizedBounds,
    boundsSignificantlyEqual,
    detectBlackBarsFromPixels,
} from "./video-aspect"

const SAMPLE_WIDTH = 192
const SAMPLE_HEIGHT = 108
const ACTIVE_POLL_INTERVAL_MS = 1500
const WARMUP_MAX_SAMPLES = 4
// Once this many bright frames confirm the active bounds, lock for the rest of
// the episode so transient flashes, dark scenes, or seeks never flip the layout.
const LOCK_CONFIRM_SAMPLES = 3
// Require sustained consensus across consecutive bright frames before replacing
// established bounds (e.g. a 16:9 special inside a 4:3 series).
const CHANGE_CONFIRM_SAMPLES = 4

interface UseVideoContentBoundsOptions {
    videoRef: React.RefObject<HTMLVideoElement | null>
    playableUrl: string
    aspectRatio: AspectRatioMode
    seriesKey?: number | string
    initialBounds?: NormalizedBounds
    onBoundsDetected?: (bounds: NormalizedBounds) => void
}

/**
 * Inspects `<video>` frames on a tiny offscreen canvas to detect baked-in
 * pillarbox/letterbox black bars (e.g. 4:3 DBZ inside 1920x1080).
 *
 * Seeds from `initialBounds` (or the previous episode's bounds for the same
 * `seriesKey`) so advancing episodes never flashes FULL_FRAME_BOUNDS while
 * waiting for the first bright frame. Uses hysteresis + per-episode locking so
 * a single bright flash, dark scene, or seek never oscillates the aspect ratio
 * back and forth. Falls back safely to FULL_FRAME_BOUNDS when CORS blocks
 * pixel readback.
 */
export function useVideoContentBounds({
    videoRef,
    playableUrl,
    aspectRatio,
    seriesKey,
    initialBounds,
    onBoundsDetected,
}: UseVideoContentBoundsOptions): NormalizedBounds {
    const seedBounds = initialBounds ?? FULL_FRAME_BOUNDS
    const [boundsState, setBoundsState] = useState<{
        url: string
        seriesKey: number | string | undefined
        bounds: NormalizedBounds
    }>({
        url: playableUrl,
        seriesKey,
        bounds: seedBounds,
    })
    const [corsBlockedUrl, setCorsBlockedUrl] = useState<string | null>(null)

    const canvasRef = useRef<HTMLCanvasElement | null>(null)
    const ctxRef = useRef<CanvasRenderingContext2D | null>(null)
    const lastUrlRef = useRef<string | null>(null)
    const lastSeriesKeyRef = useRef<number | string | undefined>(undefined)
    const corsBlockedUrlRef = useRef<string | null>(null)
    const warmupCountRef = useRef(0)
    const currentBoundsRef = useRef<NormalizedBounds>(seedBounds)
    const hasEstablishedBoundsRef = useRef(!boundsSignificantlyEqual(seedBounds, FULL_FRAME_BOUNDS))
    const confirmCountRef = useRef(0)
    const lockedRef = useRef(false)
    const candidateBoundsRef = useRef<NormalizedBounds | null>(null)
    const candidateCountRef = useRef(0)
    const onBoundsDetectedRef = useRef(onBoundsDetected)

    // Keep the last known bounds across episode transitions within the same series
    // so there is no visible snap back to FULL_FRAME_BOUNDS before the first frame decodes.
    const sameSeries = boundsState.seriesKey === seriesKey
    const activeSeedBounds = initialBounds ?? (sameSeries ? boundsState.bounds : FULL_FRAME_BOUNDS)
    const activeSeedBoundsRef = useRef(activeSeedBounds)

    useLayoutEffect(() => {
        onBoundsDetectedRef.current = onBoundsDetected
        activeSeedBoundsRef.current = activeSeedBounds
    }, [onBoundsDetected, activeSeedBounds])

    const bounds =
        corsBlockedUrl === playableUrl
            ? FULL_FRAME_BOUNDS
            : boundsState.url === playableUrl && sameSeries
                ? boundsState.bounds
                : activeSeedBounds

    useEffect(() => {
        const urlChanged = lastUrlRef.current !== playableUrl
        const seriesChanged = lastSeriesKeyRef.current !== seriesKey
        if (urlChanged || seriesChanged) {
            const seed = activeSeedBoundsRef.current
            lastUrlRef.current = playableUrl
            lastSeriesKeyRef.current = seriesKey
            warmupCountRef.current = 0
            currentBoundsRef.current = seed
            hasEstablishedBoundsRef.current = !boundsSignificantlyEqual(seed, FULL_FRAME_BOUNDS)
            confirmCountRef.current = 0
            lockedRef.current = false
            candidateBoundsRef.current = null
            candidateCountRef.current = 0
        }

        const video = videoRef.current
        if (!video) return

        const commitBounds = (next: NormalizedBounds, persist: boolean) => {
            setBoundsState((prev) => {
                const prevSameSeries = prev.seriesKey === seriesKey
                const prevBounds = prev.url === playableUrl && prevSameSeries ? prev.bounds : activeSeedBoundsRef.current
                if (boundsSignificantlyEqual(prevBounds, next)) {
                    return prev.url === playableUrl && prevSameSeries
                        ? prev
                        : { url: playableUrl, seriesKey, bounds: prevBounds }
                }
                return { url: playableUrl, seriesKey, bounds: next }
            })
            if (persist) {
                onBoundsDetectedRef.current?.(next)
            }
        }

        const sampleFrame = () => {
            if (corsBlockedUrlRef.current === playableUrl || lockedRef.current) return
            if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return

            if (!canvasRef.current) {
                const canvas = document.createElement("canvas")
                canvas.width = SAMPLE_WIDTH
                canvas.height = SAMPLE_HEIGHT
                canvasRef.current = canvas
                ctxRef.current = canvas.getContext("2d", { willReadFrequently: true })
            }
            const ctx = ctxRef.current
            if (!ctx) return

            try {
                ctx.drawImage(video, 0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)
                const imgData = ctx.getImageData(0, 0, SAMPLE_WIDTH, SAMPLE_HEIGHT)
                const detected = detectBlackBarsFromPixels(imgData.data, SAMPLE_WIDTH, SAMPLE_HEIGHT)
                if (!detected) return

                warmupCountRef.current += 1

                if (!hasEstablishedBoundsRef.current) {
                    hasEstablishedBoundsRef.current = true
                    currentBoundsRef.current = detected
                    confirmCountRef.current = 1
                    candidateBoundsRef.current = null
                    candidateCountRef.current = 0
                    commitBounds(detected, true)
                    return
                }

                if (boundsSignificantlyEqual(detected, currentBoundsRef.current)) {
                    candidateBoundsRef.current = null
                    candidateCountRef.current = 0
                    confirmCountRef.current += 1
                    if (confirmCountRef.current >= LOCK_CONFIRM_SAMPLES) {
                        lockedRef.current = true
                    }
                    return
                }

                if (candidateBoundsRef.current && boundsSignificantlyEqual(detected, candidateBoundsRef.current)) {
                    candidateCountRef.current += 1
                } else {
                    candidateBoundsRef.current = detected
                    candidateCountRef.current = 1
                }

                if (candidateCountRef.current >= CHANGE_CONFIRM_SAMPLES) {
                    const nextBounds = candidateBoundsRef.current
                    currentBoundsRef.current = nextBounds
                    confirmCountRef.current = LOCK_CONFIRM_SAMPLES
                    lockedRef.current = true
                    candidateBoundsRef.current = null
                    candidateCountRef.current = 0
                    commitBounds(nextBounds, true)
                }
            } catch {
                // Cross-origin stream without CORS headers: disable readback for this URL.
                corsBlockedUrlRef.current = playableUrl
                setCorsBlockedUrl(playableUrl)
                lockedRef.current = true
                currentBoundsRef.current = FULL_FRAME_BOUNDS
                candidateBoundsRef.current = null
                candidateCountRef.current = 0
                commitBounds(FULL_FRAME_BOUNDS, false)
            }
        }

        const handleSeeked = () => {
            if (!lockedRef.current) {
                sampleFrame()
            }
        }

        const handleLoaded = () => {
            sampleFrame()
        }

        const handleTimeUpdate = () => {
            if (warmupCountRef.current === 0 && !lockedRef.current) {
                sampleFrame()
            }
        }

        video.addEventListener("loadeddata", handleLoaded)
        video.addEventListener("canplay", handleLoaded)
        video.addEventListener("playing", handleLoaded)
        video.addEventListener("timeupdate", handleTimeUpdate)
        video.addEventListener("seeked", handleSeeked)

        const rafId = aspectRatio !== "contain" && !lockedRef.current ? requestAnimationFrame(sampleFrame) : 0

        const intervalId = window.setInterval(() => {
            if (lockedRef.current) return
            if (aspectRatio === "contain" && warmupCountRef.current >= WARMUP_MAX_SAMPLES) return
            if (video.paused && aspectRatio === "contain") return
            sampleFrame()
        }, ACTIVE_POLL_INTERVAL_MS)

        return () => {
            if (rafId) cancelAnimationFrame(rafId)
            window.clearInterval(intervalId)
            video.removeEventListener("loadeddata", handleLoaded)
            video.removeEventListener("canplay", handleLoaded)
            video.removeEventListener("playing", handleLoaded)
            video.removeEventListener("timeupdate", handleTimeUpdate)
            video.removeEventListener("seeked", handleSeeked)
        }
    }, [videoRef, playableUrl, aspectRatio, seriesKey])

    return bounds
}
