import { describe, it, expect, vi, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type React from "react"
import { usePlayerShortcuts } from "./usePlayerShortcuts"

function setup(overrides: Partial<Parameters<typeof usePlayerShortcuts>[0]> = {}) {
    const video = document.createElement("video")
    Object.defineProperty(video, "duration", { value: 1400, configurable: true })
    const videoRef = { current: video } as React.RefObject<HTMLVideoElement | null>

    const props: Parameters<typeof usePlayerShortcuts>[0] = {
        videoRef,
        isFullscreen: false,
        skipMode: null,
        showNextEpisode: false,
        showNextCard: false,
        onNextEpisode: vi.fn(),
        hasPreviousEpisode: false,
        onPreviousEpisode: vi.fn(),
        handleSkipIntro: vi.fn(),
        onClose: vi.fn(),
        skipOpening: vi.fn(),
        skipTime: vi.fn(),
        toggleMute: vi.fn(),
        togglePlay: vi.fn(),
        toggleFullscreen: vi.fn(),
        setIsSettingsOpen: vi.fn(),
        setShowStats: vi.fn(),
        handleVolume: vi.fn(),
        onEscape: vi.fn(),
        ...overrides,
    }

    const hook = renderHook((p: typeof props) => usePlayerShortcuts(p), { initialProps: props })
    return { ...hook, props }
}

describe("usePlayerShortcuts", () => {
    afterEach(() => {
        document.body.innerHTML = ""
    })

    it("S salta el segmento activo, N avanza y P retrocede cuando hay episodio", () => {
        const { props } = setup({
            skipMode: "intro",
            showNextEpisode: true,
            hasPreviousEpisode: true,
        })

        act(() => {
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", bubbles: true }))
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true }))
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "p", bubbles: true }))
        })

        expect(props.handleSkipIntro).toHaveBeenCalledOnce()
        expect(props.onNextEpisode).toHaveBeenCalledOnce()
        expect(props.onPreviousEpisode).toHaveBeenCalledOnce()
    })

    it("Enter dispara salto o siguiente episodio desde el reproductor, pero nunca secuestra botones enfocados", () => {
        const { props, rerender } = setup({
            skipMode: "intro",
            showNextEpisode: true,
            showNextCard: true,
        })

        // Con el foco en un botón, Enter lo maneja el botón nativo (no usePlayerShortcuts)
        const btn = document.createElement("button")
        document.body.appendChild(btn)
        btn.focus()
        act(() => {
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        })
        expect(props.handleSkipIntro).not.toHaveBeenCalled()
        expect(props.onNextEpisode).not.toHaveBeenCalled()

        // Sin foco en botón: Enter salta segmento si skipMode != null
        btn.blur()
        act(() => {
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        })
        expect(props.handleSkipIntro).toHaveBeenCalledOnce()

        // Sin skipMode y con tarjeta Siguiente visible: Enter avanza
        rerender({ ...props, skipMode: null, showNextCard: true })
        act(() => {
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        })
        expect(props.onNextEpisode).toHaveBeenCalledOnce()
    })

    it("Escape delega a onEscape incluso cuando hay controles no textuales", () => {
        const { props } = setup()
        act(() => {
            window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
        })
        expect(props.onEscape).toHaveBeenCalledOnce()
    })
})
