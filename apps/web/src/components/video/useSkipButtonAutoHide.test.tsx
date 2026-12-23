import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SKIP_INTRO_AUTO_HIDE_MS, useSkipButtonAutoHide, type SkipOverlayMode } from "./useSkipButtonAutoHide"

describe("useSkipButtonAutoHide", () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it.each(["intro", "recap"] as const)(
        "muestra %s al entrar incluso con controles ocultos y lo oculta automáticamente tras 5s",
        (skipMode) => {
            const { result } = renderHook(() =>
                useSkipButtonAutoHide({
                    skipMode,
                    eligible: true,
                    controlsVisible: false,
                    isPlaying: true,
                })
            )

            expect(result.current.visible).toBe(true)

            act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS - 1))
            expect(result.current.visible).toBe(true)

            act(() => vi.advanceTimersByTime(1))
            expect(result.current.visible).toBe(false)
        }
    )

    it("reaparece cuando los controles vuelven a ser visibles y se vuelve a ocultar con ellos", () => {
        const { result, rerender } = renderHook(
            ({ controlsVisible }: { controlsVisible: boolean }) =>
                useSkipButtonAutoHide({
                    skipMode: "intro",
                    eligible: true,
                    controlsVisible,
                    isPlaying: true,
                }),
            { initialProps: { controlsVisible: false } }
        )

        act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS))
        expect(result.current.visible).toBe(false)

        // Mover el mouse / mostrar controles
        rerender({ controlsVisible: true })
        expect(result.current.visible).toBe(true)

        // Los controles se ocultan de nuevo
        rerender({ controlsVisible: false })
        expect(result.current.visible).toBe(false)
    })

    it("permanece visible mientras el usuario pasa el cursor o enfoca el botón", () => {
        const { result } = renderHook(() =>
            useSkipButtonAutoHide({
                skipMode: "intro",
                eligible: true,
                controlsVisible: false,
                isPlaying: true,
            })
        )

        act(() => result.current.interactionHandlers.onMouseEnter())
        act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS))
        expect(result.current.visible).toBe(true)

        act(() => result.current.interactionHandlers.onMouseLeave())
        expect(result.current.visible).toBe(false)

        act(() => result.current.interactionHandlers.onFocus())
        expect(result.current.visible).toBe(true)

        act(() => result.current.interactionHandlers.onBlur())
        expect(result.current.visible).toBe(false)
    })

    it("permanece visible mientras el video está pausado", () => {
        const { result, rerender } = renderHook(
            ({ isPlaying }: { isPlaying: boolean }) =>
                useSkipButtonAutoHide({
                    skipMode: "recap",
                    eligible: true,
                    controlsVisible: false,
                    isPlaying,
                }),
            { initialProps: { isPlaying: false } }
        )

        act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS * 2))
        expect(result.current.visible).toBe(true)

        rerender({ isPlaying: true })
        expect(result.current.visible).toBe(false)
    })

    it.each(["outro", "preview"] as const)(
        "no oculta automáticamente el botón en modo %s",
        (skipMode) => {
            const { result } = renderHook(() =>
                useSkipButtonAutoHide({
                    skipMode,
                    eligible: true,
                    controlsVisible: false,
                    isPlaying: true,
                })
            )

            expect(result.current.visible).toBe(true)
            act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS * 4))
            expect(result.current.visible).toBe(true)
        }
    )

    it("reinicia la ventana inicial de 5s al pasar de intro a resumen o re-entrar al segmento", () => {
        const { result, rerender } = renderHook(
            ({ skipMode, eligible }: { skipMode: SkipOverlayMode; eligible: boolean }) =>
                useSkipButtonAutoHide({
                    skipMode,
                    eligible,
                    controlsVisible: false,
                    isPlaying: true,
                }),
            { initialProps: { skipMode: "intro" as SkipOverlayMode, eligible: true } }
        )

        act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS))
        expect(result.current.visible).toBe(false)

        // Transición a resumen separado: vuelve a revelarse 5s
        rerender({ skipMode: "recap", eligible: true })
        expect(result.current.visible).toBe(true)

        act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS))
        expect(result.current.visible).toBe(false)

        // Sale y vuelve a entrar (ej. seek hacia atrás a la intro)
        rerender({ skipMode: null, eligible: false })
        expect(result.current.visible).toBe(false)

        rerender({ skipMode: "intro", eligible: true })
        expect(result.current.visible).toBe(true)
    })
})
