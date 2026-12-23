import { StrictMode } from "react"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CONTROLS_HIDE_DELAY_MS, usePlayerControlsVisibility } from "./usePlayerControlsVisibility"

describe("autoocultado de controles", () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => { vi.useRealTimers(); document.body.innerHTML = "" })

    it.each(["player-top-bar", "player-bottom-bar"])("mantiene visibles los controles enfocados en %s", async (className) => {
        const bar = document.createElement("div")
        bar.className = className
        const button = document.createElement("button")
        bar.appendChild(button)
        document.body.appendChild(bar)
        const { result } = renderHook(() => usePlayerControlsVisibility({ isPlaying: true }))
        await act(async () => {})
        button.focus()
        act(() => vi.advanceTimersByTime(CONTROLS_HIDE_DELAY_MS))
        expect(result.current.controlsVisible).toBe(true)
        button.blur()
        act(() => result.current.triggerControlsVisibility())
        act(() => vi.advanceTimersByTime(CONTROLS_HIDE_DELAY_MS))
        expect(result.current.controlsVisible).toBe(false)
    })

    it("no crea timers desde microtareas después de desmontarse en StrictMode", async () => {
        const view = renderHook(() => usePlayerControlsVisibility({ isPlaying: true }), { wrapper: StrictMode })
        view.unmount()
        await act(async () => {})
        expect(vi.getTimerCount()).toBe(0)
    })

    it("StrictMode conserva un único timer y lo cancela al desmontar", async () => {
        const view = renderHook(() => usePlayerControlsVisibility({ isPlaying: true }), { wrapper: StrictMode })
        await act(async () => {})
        expect(vi.getTimerCount()).toBe(1)
        view.unmount()
        expect(vi.getTimerCount()).toBe(0)
    })

    it("respeta un hideDelayMs personalizado de 5000 ms", async () => {
        const { result } = renderHook(() => usePlayerControlsVisibility({ isPlaying: true, hideDelayMs: 5000 }))
        await act(async () => {})
        act(() => vi.advanceTimersByTime(3000))
        expect(result.current.controlsVisible).toBe(true)
        act(() => vi.advanceTimersByTime(2000))
        expect(result.current.controlsVisible).toBe(false)
    })

    it("con hideDelayMs=0 (Nunca) no programa timers y mantiene visibles los controles", async () => {
        const { result } = renderHook(() => usePlayerControlsVisibility({ isPlaying: true, hideDelayMs: 0 }))
        await act(async () => {})
        expect(vi.getTimerCount()).toBe(0)
        act(() => vi.advanceTimersByTime(60_000))
        expect(result.current.controlsVisible).toBe(true)
    })

    it("cambiar hideDelayMs de 3000 a 0 cancela el timer pendiente y mantiene visibles los controles", async () => {
        const { result, rerender } = renderHook(
            ({ hideDelayMs }: { hideDelayMs: number }) => usePlayerControlsVisibility({ isPlaying: true, hideDelayMs }),
            { initialProps: { hideDelayMs: 3000 } }
        )
        await act(async () => {})
        expect(vi.getTimerCount()).toBe(1)
        act(() => vi.advanceTimersByTime(2000))
        rerender({ hideDelayMs: 0 })
        await act(async () => {})
        expect(vi.getTimerCount()).toBe(0)
        act(() => vi.advanceTimersByTime(10_000))
        expect(result.current.controlsVisible).toBe(true)
    })
})
