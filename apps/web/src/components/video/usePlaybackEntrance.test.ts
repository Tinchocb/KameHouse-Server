import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import {
    usePlaybackEntrance,
    ENTRANCE_MIN_HOLD_MS,
    ENTRANCE_REVEAL_MS,
    ENTRANCE_REVEAL_REDUCED_MS,
    ENTRANCE_SPINNER_DELAY_MS,
} from "./usePlaybackEntrance"

const reducedMock = vi.hoisted(() => ({ value: false }))
vi.mock("@/hooks/use-reduced-motion", () => ({
    useReducedMotion: () => reducedMock.value,
}))

describe("usePlaybackEntrance", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        reducedMock.value = false
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it("arranca en loading sin spinner y muestra el spinner tras ENTRANCE_SPINNER_DELAY_MS", async () => {
        const { result } = renderHook(
            (props: { status: "loading" | "ready" | "error"; episodeTransitionActive: boolean }) =>
                usePlaybackEntrance(props),
            { initialProps: { status: "loading", episodeTransitionActive: false } }
        )

        expect(result.current.phase).toBe("loading")
        expect(result.current.showLoadingIndicator).toBe(false)
        expect(result.current.revealDurationMs).toBe(ENTRANCE_REVEAL_MS)

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_SPINNER_DELAY_MS - 1)
        })
        expect(result.current.showLoadingIndicator).toBe(false)

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1)
        })
        expect(result.current.phase).toBe("loading")
        expect(result.current.showLoadingIndicator).toBe(true)
    })

    it("respeta el mínimo de espera de ENTRANCE_MIN_HOLD_MS antes de pasar a revealing y luego a done", async () => {
        const { result, rerender } = renderHook(
            (props: { status: "loading" | "ready" | "error"; episodeTransitionActive: boolean }) =>
                usePlaybackEntrance(props),
            { initialProps: { status: "loading", episodeTransitionActive: false } }
        )

        await act(async () => {
            await vi.advanceTimersByTimeAsync(100)
        })
        rerender({ status: "ready", episodeTransitionActive: false })

        // Todavía faltan 320ms del hold mínimo
        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_MIN_HOLD_MS - 100 - 1)
        })
        expect(result.current.phase).toBe("loading")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1)
        })
        expect(result.current.phase).toBe("revealing")
        expect(result.current.showLoadingIndicator).toBe(false)

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_REVEAL_MS - 1)
        })
        expect(result.current.phase).toBe("revealing")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1)
        })
        expect(result.current.phase).toBe("done")
    })

    it("espera al evento playing del video antes de revelar cuando videoRef aún no está reproduciendo", async () => {
        const video = new EventTarget() as EventTarget & Record<string, unknown>
        Object.assign(video, { paused: true, readyState: 1 })
        const videoRef = { current: video as unknown as HTMLVideoElement }

        const { result } = renderHook(
            (props: { status: "loading" | "ready" | "error"; episodeTransitionActive: boolean }) =>
                usePlaybackEntrance({ ...props, videoRef }),
            { initialProps: { status: "ready", episodeTransitionActive: false } }
        )

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_MIN_HOLD_MS)
        })
        expect(result.current.phase).toBe("loading")

        act(() => {
            video.dispatchEvent(new Event("playing"))
        })
        expect(result.current.phase).toBe("revealing")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_REVEAL_MS)
        })
        expect(result.current.phase).toBe("done")
    })

    it("usa tiempos reducidos cuando prefers-reduced-motion está activo", async () => {
        reducedMock.value = true
        const { result, rerender } = renderHook(
            (props: { status: "loading" | "ready" | "error"; episodeTransitionActive: boolean }) =>
                usePlaybackEntrance(props),
            { initialProps: { status: "loading", episodeTransitionActive: false } }
        )

        expect(result.current.revealDurationMs).toBe(ENTRANCE_REVEAL_REDUCED_MS)
        rerender({ status: "ready", episodeTransitionActive: false })

        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        expect(result.current.phase).toBe("revealing")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_REVEAL_REDUCED_MS)
        })
        expect(result.current.phase).toBe("done")
    })

    it("cierra inmediatamente ante status='error' o episodeTransitionActive=true", async () => {
        const errorHook = renderHook(
            (props: { status: "loading" | "ready" | "error"; episodeTransitionActive: boolean }) =>
                usePlaybackEntrance(props),
            { initialProps: { status: "loading", episodeTransitionActive: false } }
        )

        errorHook.rerender({ status: "error", episodeTransitionActive: false })
        expect(errorHook.result.current.phase).toBe("done")
        expect(errorHook.result.current.showLoadingIndicator).toBe(false)

        const transitionHook = renderHook(
            (props: { status: "loading" | "ready" | "error"; episodeTransitionActive: boolean }) =>
                usePlaybackEntrance(props),
            { initialProps: { status: "loading", episodeTransitionActive: true } }
        )
        expect(transitionHook.result.current.phase).toBe("done")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        expect(errorHook.result.current.phase).toBe("done")
        expect(transitionHook.result.current.phase).toBe("done")
    })

    it("no vuelve a activarse una vez que alcanzó la fase done", async () => {
        const { result, rerender } = renderHook(
            (props: { status: "loading" | "ready" | "error"; episodeTransitionActive: boolean }) =>
                usePlaybackEntrance(props),
            { initialProps: { status: "ready", episodeTransitionActive: false } }
        )

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_MIN_HOLD_MS)
        })
        expect(result.current.phase).toBe("revealing")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTRANCE_REVEAL_MS)
        })
        expect(result.current.phase).toBe("done")

        rerender({ status: "loading", episodeTransitionActive: false })
        expect(result.current.phase).toBe("done")
        expect(result.current.showLoadingIndicator).toBe(false)
    })
})
