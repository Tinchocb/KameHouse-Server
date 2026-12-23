import { describe, it, expect, vi, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { useVideoContentBounds } from "./useVideoContentBounds"
import { FULL_FRAME_BOUNDS } from "./video-aspect"

function makeVideoElement() {
    const video = document.createElement("video")
    Object.defineProperty(video, "readyState", { value: 4, configurable: true })
    Object.defineProperty(video, "videoWidth", { value: 1920, configurable: true })
    Object.defineProperty(video, "videoHeight", { value: 1080, configurable: true })
    return video
}

describe("useVideoContentBounds", () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("detects baked 4:3 pillarboxes on a bright frame and resets on CORS SecurityError", () => {
        const W = 192
        const H = 108
        const pixels = new Uint8ClampedArray(W * H * 4)
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4
                const isBar = x < 24 || x >= W - 24
                pixels[i] = isBar ? 16 : 200
                pixels[i + 1] = isBar ? 16 : 140
                pixels[i + 2] = isBar ? 16 : 60
                pixels[i + 3] = 255
            }
        }

        const getImageData = vi.fn().mockReturnValue({ data: pixels, width: W, height: H })
        const drawImage = vi.fn()
        vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
            drawImage,
            getImageData,
        } as unknown as CanvasRenderingContext2D)

        const video = makeVideoElement()
        const videoRef = { current: video }

        const { result, rerender } = renderHook(
            ({ playableUrl, aspectRatio }) => useVideoContentBounds({ videoRef, playableUrl, aspectRatio }),
            { initialProps: { playableUrl: "/api/v1/stream/ep1.mp4", aspectRatio: "fill" as const } },
        )

        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })

        expect(result.current.left).toBeCloseTo(0.129, 2)
        expect(result.current.right).toBeCloseTo(0.871, 2)
        expect(result.current.top).toBe(0)
        expect(result.current.bottom).toBe(1)

        // Switching to a cross-origin tainted URL resets safely to FULL_FRAME_BOUNDS
        getImageData.mockImplementation(() => {
            throw new DOMException("Tainted canvas", "SecurityError")
        })
        rerender({ playableUrl: "https://external.example/ep2.mp4", aspectRatio: "fill" })

        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })

        expect(result.current).toEqual(FULL_FRAME_BOUNDS)
    })

    it("preserves detected bounds across episode transitions for the same series without flashing FULL_FRAME_BOUNDS", () => {
        const W = 192
        const H = 108
        const brightPixels = new Uint8ClampedArray(W * H * 4)
        const darkPixels = new Uint8ClampedArray(W * H * 4)
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4
                const isBar = x < 24 || x >= W - 24
                brightPixels[i] = isBar ? 16 : 200
                brightPixels[i + 1] = isBar ? 16 : 140
                brightPixels[i + 2] = isBar ? 16 : 60
                brightPixels[i + 3] = 255

                darkPixels[i] = 8
                darkPixels[i + 1] = 8
                darkPixels[i + 2] = 8
                darkPixels[i + 3] = 255
            }
        }

        const getImageData = vi.fn().mockReturnValue({ data: brightPixels, width: W, height: H })
        vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
            drawImage: vi.fn(),
            getImageData,
        } as unknown as CanvasRenderingContext2D)

        const video = makeVideoElement()
        const videoRef = { current: video }
        const onBoundsDetected = vi.fn()

        const { result, rerender } = renderHook(
            ({ playableUrl, seriesKey, initialBounds }) =>
                useVideoContentBounds({
                    videoRef,
                    playableUrl,
                    aspectRatio: "fill",
                    seriesKey,
                    initialBounds,
                    onBoundsDetected,
                }),
            {
                initialProps: {
                    playableUrl: "/api/v1/stream/ep1.mp4",
                    seriesKey: 42 as number | undefined,
                    initialBounds: undefined as typeof FULL_FRAME_BOUNDS | undefined,
                },
            },
        )

        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })

        expect(result.current.left).toBeCloseTo(0.129, 2)
        expect(onBoundsDetected).toHaveBeenCalledTimes(1)
        const savedBounds = onBoundsDetected.mock.calls[0][0]

        // Advance to episode 2 (dark fade-in initially): bounds must stay stretched, never flash FULL_FRAME_BOUNDS
        getImageData.mockReturnValue({ data: darkPixels, width: W, height: H })
        rerender({
            playableUrl: "/api/v1/stream/ep2.mp4",
            seriesKey: 42,
            initialBounds: savedBounds,
        })

        expect(result.current.left).toBeCloseTo(0.129, 2)

        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })
        expect(result.current.left).toBeCloseTo(0.129, 2)

        // Switching to a different series without saved bounds resets to FULL_FRAME_BOUNDS
        rerender({
            playableUrl: "/api/v1/stream/other-series-ep1.mp4",
            seriesKey: 99,
            initialBounds: undefined,
        })
        expect(result.current).toEqual(FULL_FRAME_BOUNDS)
    })

    it("does not flip back to FULL_FRAME_BOUNDS on transient flashes or seeked events once bounds are established", () => {
        const W = 192
        const H = 108
        const pillarboxPixels = new Uint8ClampedArray(W * H * 4)
        const flashPixels = new Uint8ClampedArray(W * H * 4)
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4
                const isBar = x < 24 || x >= W - 24
                pillarboxPixels[i] = isBar ? 16 : 200
                pillarboxPixels[i + 1] = isBar ? 16 : 140
                pillarboxPixels[i + 2] = isBar ? 16 : 60
                pillarboxPixels[i + 3] = 255

                // Full-frame bright flash (no black bars)
                flashPixels[i] = 230
                flashPixels[i + 1] = 230
                flashPixels[i + 2] = 230
                flashPixels[i + 3] = 255
            }
        }

        const getImageData = vi.fn().mockReturnValue({ data: pillarboxPixels, width: W, height: H })
        vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
            drawImage: vi.fn(),
            getImageData,
        } as unknown as CanvasRenderingContext2D)

        const video = makeVideoElement()
        const videoRef = { current: video }
        const onBoundsDetected = vi.fn()

        const { result } = renderHook(() =>
            useVideoContentBounds({
                videoRef,
                playableUrl: "/api/v1/stream/ep1.mp4",
                aspectRatio: "fill",
                seriesKey: 7,
                onBoundsDetected,
            }),
        )

        // First bright frame establishes 4:3 pillarbox bounds
        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })
        expect(result.current.left).toBeCloseTo(0.129, 2)

        // A transient full-frame flash + seeked must NOT snap back to FULL_FRAME_BOUNDS
        getImageData.mockReturnValue({ data: flashPixels, width: W, height: H })
        act(() => {
            video.dispatchEvent(new Event("seeked"))
            video.dispatchEvent(new Event("playing"))
        })
        expect(result.current.left).toBeCloseTo(0.129, 2)
        expect(onBoundsDetected).toHaveBeenCalledTimes(1)

        // Confirming with 2 more pillarbox frames locks the episode so even many later flashes cannot change it
        getImageData.mockReturnValue({ data: pillarboxPixels, width: W, height: H })
        act(() => {
            video.dispatchEvent(new Event("playing"))
            video.dispatchEvent(new Event("canplay"))
        })
        getImageData.mockReturnValue({ data: flashPixels, width: W, height: H })
        act(() => {
            for (let k = 0; k < 6; k++) {
                video.dispatchEvent(new Event("seeked"))
                video.dispatchEvent(new Event("playing"))
            }
        })
        expect(result.current.left).toBeCloseTo(0.129, 2)
        expect(onBoundsDetected).toHaveBeenCalledTimes(1)
    })

    it("uses the latest onBoundsDetected callback after rerender and keeps CORS fallback on revisit", () => {
        const W = 192
        const H = 108
        const pixels = new Uint8ClampedArray(W * H * 4)
        for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
                const i = (y * W + x) * 4
                const isBar = x < 24 || x >= W - 24
                pixels[i] = isBar ? 16 : 200
                pixels[i + 1] = isBar ? 16 : 140
                pixels[i + 2] = isBar ? 16 : 60
                pixels[i + 3] = 255
            }
        }

        const getImageData = vi.fn().mockImplementation(() => {
            throw new DOMException("Tainted canvas", "SecurityError")
        })
        vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
            drawImage: vi.fn(),
            getImageData,
        } as unknown as CanvasRenderingContext2D)

        const video = makeVideoElement()
        const videoRef = { current: video }
        const firstCallback = vi.fn()
        const secondCallback = vi.fn()

        const { result, rerender } = renderHook(
            ({ playableUrl, onBoundsDetected, initialBounds }) =>
                useVideoContentBounds({
                    videoRef,
                    playableUrl,
                    aspectRatio: "fill",
                    seriesKey: 10,
                    initialBounds,
                    onBoundsDetected,
                }),
            {
                initialProps: {
                    playableUrl: "https://external.example/blocked.mp4",
                    onBoundsDetected: firstCallback,
                    initialBounds: undefined as typeof FULL_FRAME_BOUNDS | undefined,
                },
            },
        )

        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })
        expect(result.current).toEqual(FULL_FRAME_BOUNDS)
        expect(getImageData).toHaveBeenCalledTimes(1)

        getImageData.mockReturnValue({ data: pixels, width: W, height: H })
        rerender({
            playableUrl: "/api/v1/stream/ep2.mp4",
            onBoundsDetected: secondCallback,
            initialBounds: undefined,
        })
        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })
        expect(firstCallback).not.toHaveBeenCalled()
        expect(secondCallback).toHaveBeenCalledTimes(1)
        const savedBounds = secondCallback.mock.calls[0][0]

        const callsBeforeRevisit = getImageData.mock.calls.length
        rerender({
            playableUrl: "https://external.example/blocked.mp4",
            onBoundsDetected: secondCallback,
            initialBounds: savedBounds,
        })
        expect(result.current).toEqual(FULL_FRAME_BOUNDS)
        act(() => {
            video.dispatchEvent(new Event("loadeddata"))
        })
        expect(getImageData).toHaveBeenCalledTimes(callsBeforeRevisit)
        expect(result.current).toEqual(FULL_FRAME_BOUNDS)
    })
})
