import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type React from "react"
import {
    useEpisodeTransition,
    EXIT_NEXT_MS,
    EXIT_NEXT_ENDED_MS,
    EXIT_NEXT_REDUCED_MS,
    ENTER_NEXT_MS,
    EXIT_SKIP_MS,
    ENTER_SKIP_MS,
    LOADING_SPINNER_DELAY_MS,
    EAGER_SKIP_SEEK_TIMEOUT_MS,
    SEEK_WAIT_TIMEOUT_MS,
} from "./useEpisodeTransition"

const reducedMock = vi.hoisted(() => ({ value: false }))
vi.mock("@/hooks/use-reduced-motion", () => ({
    useReducedMotion: () => reducedMock.value,
}))

function fakeVideo(initialVolume = 0.8, ready = true) {
    const v = new EventTarget() as EventTarget & Record<string, unknown>
    Object.assign(v, {
        volume: initialVolume,
        currentTime: 0,
        paused: false,
        readyState: ready ? 4 : 0,
        videoWidth: ready ? 1920 : 0,
        videoHeight: ready ? 1080 : 0,
    })
    return v as unknown as HTMLVideoElement & EventTarget
}

function setup(overrides: Partial<Parameters<typeof useEpisodeTransition>[0]> = {}, { videoReady = true } = {}) {
    const video = fakeVideo(0.8, videoReady)
    const videoRef = { current: video } as React.RefObject<HTMLVideoElement | null>
    const isAudioFadingRef = { current: false }
    const onBeforeCommit = vi.fn()
    const onNewEpisodeReady = vi.fn(() => false)

    const base: Parameters<typeof useEpisodeTransition>[0] = {
        videoRef,
        episodeKey: "10_1_http://x/ep1.m3u8",
        playableUrl: "http://x/ep1.m3u8",
        status: "ready",
        volume: 0.8,
        isMuted: false,
        isAudioFadingRef,
        onBeforeCommit,
        onNewEpisodeReady,
        ...overrides,
    }

    const hook = renderHook((p: typeof base) => useEpisodeTransition(p), { initialProps: base })
    return { ...hook, base, video, isAudioFadingRef, onBeforeCommit, onNewEpisodeReady }
}

describe("useEpisodeTransition", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        reducedMock.value = false
        let rafNow = 0
        vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
            return setTimeout(() => {
                rafNow += 16
                cb(rafNow)
            }, 16) as unknown as number
        })
        vi.stubGlobal("cancelAnimationFrame", (id: number) => {
            clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
        })
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        vi.useRealTimers()
    })

    it("funde suavemente a negro (380ms/520ms) y restaura audio sin página intermedia ni frame congelado", async () => {
        const { result, rerender, base, video, isAudioFadingRef, onBeforeCommit } = setup()
        const commit = vi.fn()

        let started = false
        act(() => {
            started = result.current.requestNextEpisodeTransition(commit, { isAutomatic: true })
        })
        expect(started).toBe(true)
        expect(result.current.transition.phase).toBe("exiting")
        expect(result.current.transition.kind).toBe("next-episode")
        expect(result.current.transition.exitDurationMs).toBe(EXIT_NEXT_MS)
        expect(result.current.transition.enterDurationMs).toBe(ENTER_NEXT_MS)
        expect(isAudioFadingRef.current).toBe(true)
        expect(commit).not.toHaveBeenCalled()

        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS)
        })
        expect(onBeforeCommit).toHaveBeenCalledOnce()
        expect(commit).toHaveBeenCalledOnce()
        expect(result.current.transition.phase).toBe("loading")
        expect(result.current.transition.showLoadingIndicator).toBe(false)
        expect(video.volume).toBe(0)

        // Tras 1200 ms recién aparece un spinner mínimo
        await act(async () => {
            await vi.advanceTimersByTimeAsync(LOADING_SPINNER_DELAY_MS - 10)
        })
        expect(result.current.transition.showLoadingIndicator).toBe(false)
        await act(async () => {
            await vi.advanceTimersByTimeAsync(10)
        })
        expect(result.current.transition.showLoadingIndicator).toBe(true)

        // Llega el nuevo episodio listo
        rerender({
            ...base,
            episodeKey: "10_2_http://x/ep2.m3u8",
            playableUrl: "http://x/ep2.m3u8",
            status: "ready",
        })

        // Espera el doble rAF para asegurar el primer frame pintado del nuevo episodio
        await act(async () => {
            await vi.advanceTimersByTimeAsync(40)
        })
        expect(result.current.transition.phase).toBe("entering")
        expect(result.current.transition.showLoadingIndicator).toBe(false)

        // A mitad del fade-in el audio sigue subiendo suavemente (sin tope abrupto de 200ms)
        await act(async () => {
            await vi.advanceTimersByTimeAsync(200)
        })
        expect(video.volume).toBeGreaterThan(0.1)
        expect(video.volume).toBeLessThan(0.75)

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTER_NEXT_MS - 200)
        })
        expect(result.current.transition.phase).toBe("idle")
        expect(isAudioFadingRef.current).toBe(false)
        expect(video.volume).toBeCloseTo(0.8, 2)
    })

    it("cuando el episodio terminó (ended=true) mantiene un dip suave a negro de EXIT_NEXT_ENDED_MS", async () => {
        const { result } = setup()
        const commit = vi.fn()

        act(() => {
            result.current.requestNextEpisodeTransition(commit, { ended: true, isAutomatic: true })
        })
        expect(result.current.transition.phase).toBe("exiting")
        expect(result.current.transition.exitDurationMs).toBe(EXIT_NEXT_ENDED_MS)
        expect(commit).not.toHaveBeenCalled()

        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_ENDED_MS)
        })
        expect(commit).toHaveBeenCalledOnce()
        expect(result.current.transition.phase).toBe("loading")
    })

    it("no entra prematuramente si status es ready antes de cambiar episodeKey", async () => {
        const { result, rerender, base } = setup()
        act(() => {
            result.current.requestNextEpisodeTransition(vi.fn(), { isAutomatic: false })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS)
        })
        expect(result.current.transition.phase).toBe("loading")

        rerender({ ...base, status: "ready" })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(50)
        })
        expect(result.current.transition.phase).toBe("loading")
    })

    it("sostiene el frame congelado hasta seeked cuando onNewEpisodeReady salta intro en t=0", async () => {
        const onNewEpisodeReady = vi.fn(() => true)
        const { result, rerender, base, video } = setup({ onNewEpisodeReady })

        act(() => {
            result.current.requestNextEpisodeTransition(vi.fn(), { isAutomatic: false })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS)
        })

        rerender({
            ...base,
            episodeKey: "10_2_http://x/ep2.m3u8",
            playableUrl: "http://x/ep2.m3u8",
            status: "ready",
        })
        expect(onNewEpisodeReady).toHaveBeenCalledOnce()
        await act(async () => {
            await vi.advanceTimersByTimeAsync(100)
        })
        expect(result.current.transition.phase).toBe("loading")

        act(() => {
            video.dispatchEvent(new Event("seeked"))
        })
        expect(result.current.transition.phase).toBe("entering")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTER_NEXT_MS)
        })
        expect(result.current.transition.phase).toBe("idle")
    })

    it("abre por timeout si seeked del salto inicial tarda demasiado", async () => {
        const onNewEpisodeReady = vi.fn(() => true)
        const { result, rerender, base } = setup({ onNewEpisodeReady })

        act(() => {
            result.current.requestNextEpisodeTransition(vi.fn(), { isAutomatic: false })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS)
        })

        rerender({
            ...base,
            episodeKey: "10_2_http://x/ep2.m3u8",
            playableUrl: "http://x/ep2.m3u8",
            status: "ready",
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EAGER_SKIP_SEEK_TIMEOUT_MS)
        })
        expect(result.current.transition.phase).toBe("entering")
    })

    it("cancelTransition durante exiting aborta commit, llama onCancel y restaura volumen", async () => {
        const { result, video, isAudioFadingRef } = setup()
        const commit = vi.fn()
        const onCancel = vi.fn()

        act(() => {
            result.current.requestNextEpisodeTransition(commit, { isAutomatic: true, onCancel })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(40)
        })
        expect(result.current.transition.phase).toBe("exiting")

        act(() => {
            result.current.cancelTransition()
        })
        expect(result.current.transition.phase).toBe("idle")
        expect(onCancel).toHaveBeenCalledOnce()
        expect(commit).not.toHaveBeenCalled()

        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS + 200)
        })
        expect(commit).not.toHaveBeenCalled()
        expect(video.volume).toBeCloseTo(0.8, 2)
        expect(isAudioFadingRef.current).toBe(false)
    })

    it("aborta inmediatamente y restaura audio si status pasa a error durante loading", async () => {
        const { result, rerender, base, video, isAudioFadingRef } = setup()

        act(() => {
            result.current.requestNextEpisodeTransition(vi.fn(), { isAutomatic: false })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS)
        })
        expect(result.current.transition.phase).toBe("loading")

        rerender({ ...base, status: "error" })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        expect(result.current.transition.phase).toBe("idle")
        expect(isAudioFadingRef.current).toBe(false)
        expect(video.volume).toBe(0.8)
    })

    it("ejecuta skip-outro dentro del episodio esperando seeked y llamando onReveal", async () => {
        const { result, video, isAudioFadingRef } = setup()
        const commit = vi.fn(() => {
            video.currentTime = 1350
        })
        const onReveal = vi.fn()

        act(() => {
            result.current.requestOutroSkipTransition(commit, { onReveal })
        })
        expect(result.current.transition.phase).toBe("exiting")
        expect(result.current.transition.kind).toBe("skip-outro")

        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_SKIP_MS)
        })
        expect(commit).toHaveBeenCalledOnce()
        expect(result.current.transition.phase).toBe("loading")
        expect(onReveal).not.toHaveBeenCalled()

        act(() => {
            video.dispatchEvent(new Event("seeked"))
        })
        expect(result.current.transition.phase).toBe("entering")
        expect(onReveal).toHaveBeenCalledOnce()

        await act(async () => {
            await vi.advanceTimersByTimeAsync(ENTER_SKIP_MS)
        })
        expect(result.current.transition.phase).toBe("idle")
        expect(isAudioFadingRef.current).toBe(false)
        expect(video.volume).toBeCloseTo(0.8, 2)
    })

    it("skip-outro avanza con timeout de respaldo si no se dispara seeked", async () => {
        const { result } = setup()
        const onReveal = vi.fn()

        act(() => {
            result.current.requestOutroSkipTransition(vi.fn(), { onReveal })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_SKIP_MS + SEEK_WAIT_TIMEOUT_MS)
        })
        expect(result.current.transition.phase).toBe("entering")
        expect(onReveal).toHaveBeenCalledOnce()
    })

    it("respeta prefers-reduced-motion y no altera volumen si el video está silenciado", async () => {
        reducedMock.value = true
        const { result, video } = setup({ isMuted: true })
        video.volume = 0.65
        const commit = vi.fn()

        act(() => {
            result.current.requestNextEpisodeTransition(commit, { isAutomatic: true })
        })
        expect(result.current.transition.exitDurationMs).toBe(EXIT_NEXT_REDUCED_MS)

        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_REDUCED_MS)
        })
        expect(commit).toHaveBeenCalledOnce()
        expect(video.volume).toBe(0.65)
    })

    it("reenvía completed=true a onBeforeCommit al avanzar desde outro/ended y lo limpia al cancelar", async () => {
        const { result, onBeforeCommit } = setup()
        const commit = vi.fn()

        act(() => {
            result.current.requestNextEpisodeTransition(commit, { isAutomatic: true, completed: true })
        })
        act(() => {
            result.current.cancelTransition()
        })
        expect(onBeforeCommit).not.toHaveBeenCalled()

        // Un salto manual sin completed no debe marcar el episodio como completado
        act(() => {
            result.current.requestNextEpisodeTransition(commit, { isAutomatic: false })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS)
        })
        expect(onBeforeCommit).toHaveBeenLastCalledWith(undefined)

        // Nuevo episodio para volver a idle y probar completed: true
        const b = setup()
        act(() => {
            b.result.current.requestNextEpisodeTransition(vi.fn(), { isAutomatic: true, completed: true })
        })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(EXIT_NEXT_MS)
        })
        expect(b.onBeforeCommit).toHaveBeenCalledWith({ completed: true })
    })
})
