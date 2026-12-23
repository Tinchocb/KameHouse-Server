import { describe, it, expect, vi } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type React from "react"
import type Hls from "hls.js"
import { usePlayerHls } from "./usePlayerHls"
import { hasStartupGap } from "./hls-buffer"

function createVideoStub() {
    const video = document.createElement("video")
    Object.defineProperty(video, "readyState", { value: 2, writable: true, configurable: true })
    Object.defineProperty(video, "currentTime", { value: 0, writable: true, configurable: true })
    Object.defineProperty(video, "play", { value: vi.fn().mockResolvedValue(undefined), configurable: true })
    Object.defineProperty(video, "load", { value: vi.fn(), configurable: true })
    return video
}

describe("usePlayerHls · arranque, resume tardío y replayNonce", () => {
    it("permite que initialProgressSeconds tardío de continuidad sobreescriba un autoStartOffset provisional", () => {
        const video = createVideoStub()
        const videoRef = { current: video } as React.RefObject<HTMLVideoElement | null>
        const hlsRef = { current: null } as React.MutableRefObject<Hls | null>

        const baseProps: Parameters<typeof usePlayerHls>[0] = {
            videoRef,
            hlsRef,
            playableUrl: "/api/v1/mediastream/direct?id=1",
            backendTracks: null,
            initialProgressSeconds: 90,
            initialProgressSource: "autoStart",
            setStatus: vi.fn(),
            setIsBuffering: vi.fn(),
            setErrorMsg: vi.fn(),
            setHlsLevels: vi.fn(),
            setAudioTracks: vi.fn(),
            setSubtitleTracks: vi.fn(),
            setActiveAudioIndex: vi.fn(),
            setIsPlaying: vi.fn(),
        }

        const { rerender } = renderHook(
            (p: Parameters<typeof usePlayerHls>[0]) => usePlayerHls(p),
            { initialProps: baseProps }
        )

        act(() => {
            video.dispatchEvent(new Event("loadedmetadata"))
        })
        expect(video.currentTime).toBe(90)

        // Llega la respuesta de continuidad (450s) después del autoStartOffset (90s)
        rerender({
            ...baseProps,
            initialProgressSeconds: 450,
            initialProgressSource: "resume",
        })
        expect(video.currentTime).toBe(450)
    })

    it("extiende un autoStartOffset ya aplicado (90s -> 155s) cuando el resumen llega después de loadedmetadata", () => {
        const video = createVideoStub()
        const videoRef = { current: video } as React.RefObject<HTMLVideoElement | null>
        const hlsRef = { current: null } as React.MutableRefObject<Hls | null>

        const baseProps: Parameters<typeof usePlayerHls>[0] = {
            videoRef,
            hlsRef,
            playableUrl: "/api/v1/mediastream/direct?id=2",
            backendTracks: null,
            initialProgressSeconds: 90,
            initialProgressSource: "autoStart",
            setStatus: vi.fn(),
            setIsBuffering: vi.fn(),
            setErrorMsg: vi.fn(),
            setHlsLevels: vi.fn(),
            setAudioTracks: vi.fn(),
            setSubtitleTracks: vi.fn(),
            setActiveAudioIndex: vi.fn(),
            setIsPlaying: vi.fn(),
        }

        const { rerender } = renderHook(
            (p: Parameters<typeof usePlayerHls>[0]) => usePlayerHls(p),
            { initialProps: baseProps }
        )

        act(() => {
            video.dispatchEvent(new Event("loadedmetadata"))
        })
        expect(video.currentTime).toBe(90)

        // El resumen llega instantes después y amplía autoStartOffset a 155s
        rerender({
            ...baseProps,
            initialProgressSeconds: 155,
            initialProgressSource: "autoStart",
        })
        expect(video.currentTime).toBe(155)
    })

    it("reinicia la reproducción sin cambiar playableUrl cuando incrementa replayNonce", () => {
        const video = createVideoStub()
        const videoRef = { current: video } as React.RefObject<HTMLVideoElement | null>
        const hlsRef = { current: null } as React.MutableRefObject<Hls | null>
        const setStatus = vi.fn()

        const baseProps = {
            videoRef,
            hlsRef,
            playableUrl: "/api/v1/mediastream/direct?id=1",
            backendTracks: null,
            initialProgressSeconds: 0,
            initialProgressSource: "none" as const,
            replayNonce: 0,
            setStatus,
            setIsBuffering: vi.fn(),
            setErrorMsg: vi.fn(),
            setHlsLevels: vi.fn(),
            setAudioTracks: vi.fn(),
            setSubtitleTracks: vi.fn(),
            setActiveAudioIndex: vi.fn(),
            setIsPlaying: vi.fn(),
        }

        const { rerender } = renderHook(
            (p: Parameters<typeof usePlayerHls>[0]) => usePlayerHls(p),
            { initialProps: baseProps }
        )

        const loadCallsBefore = (video.load as ReturnType<typeof vi.fn>).mock.calls.length
        rerender({ ...baseProps, replayNonce: 1 })
        expect((video.load as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThan(loadCallsBefore)
    })
})

function createBuffered(ranges: Array<[number, number]>): TimeRanges {
    return {
        length: ranges.length,
        start: (i: number) => ranges[i][0],
        end: (i: number) => ranges[i][1],
    } as unknown as TimeRanges
}

describe("hasStartupGap", () => {
    it("detecta un hueco inicial válido entre 0..0.1s y < 0.5s", () => {
        expect(hasStartupGap({ currentTime: 0, buffered: createBuffered([[0.25, 10]]) })).toBe(true)
    })

    it("retorna false si currentTime supera 0.1s o es negativo", () => {
        expect(hasStartupGap({ currentTime: 0.15, buffered: createBuffered([[0.25, 10]]) })).toBe(false)
        expect(hasStartupGap({ currentTime: -0.1, buffered: createBuffered([[0.25, 10]]) })).toBe(false)
    })

    it("retorna false si el hueco es >= 0.5s o no hay buffer suficiente", () => {
        expect(hasStartupGap({ currentTime: 0, buffered: createBuffered([[0.5, 10]]) })).toBe(false)
        expect(hasStartupGap({ currentTime: 0, buffered: createBuffered([]) })).toBe(false)
        expect(hasStartupGap({ currentTime: 0, buffered: createBuffered([[0.2, 0.22]]) })).toBe(false)
    })
})
