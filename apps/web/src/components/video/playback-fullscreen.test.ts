import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import {
    exitPlaybackFullscreen,
    isPlaybackFullscreen,
    requestPlaybackFullscreen,
} from "./playback-fullscreen"

describe("playback-fullscreen", () => {
    const originalFullscreenElement = Object.getOwnPropertyDescriptor(document, "fullscreenElement")
    const originalExitFullscreen = Object.getOwnPropertyDescriptor(document, "exitFullscreen")
    const originalRequestFullscreen = Object.getOwnPropertyDescriptor(document.documentElement, "requestFullscreen")

    beforeEach(() => {
        vi.restoreAllMocks()
    })

    afterEach(() => {
        if (originalFullscreenElement) {
            Object.defineProperty(document, "fullscreenElement", originalFullscreenElement)
        } else {
            delete (document as unknown as Record<string, unknown>).fullscreenElement
        }
        if (originalExitFullscreen) {
            Object.defineProperty(document, "exitFullscreen", originalExitFullscreen)
        } else {
            delete (document as unknown as Record<string, unknown>).exitFullscreen
        }
        if (originalRequestFullscreen) {
            Object.defineProperty(document.documentElement, "requestFullscreen", originalRequestFullscreen)
        } else {
            delete (document.documentElement as unknown as Record<string, unknown>).requestFullscreen
        }
        delete (document as unknown as Record<string, unknown>).webkitFullscreenElement
        delete (document as unknown as Record<string, unknown>).webkitExitFullscreen
        delete (document.documentElement as unknown as Record<string, unknown>).webkitRequestFullscreen
    })

    it("solicita pantalla completa en document.documentElement cuando no está activo", () => {
        Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null })
        const requestMock = vi.fn().mockResolvedValue(undefined)
        Object.defineProperty(document.documentElement, "requestFullscreen", { configurable: true, value: requestMock })

        requestPlaybackFullscreen()
        expect(requestMock).toHaveBeenCalledTimes(1)
    })

    it("no solicita pantalla completa si ya existe fullscreenElement", () => {
        Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.documentElement })
        const requestMock = vi.fn().mockResolvedValue(undefined)
        Object.defineProperty(document.documentElement, "requestFullscreen", { configurable: true, value: requestMock })

        expect(isPlaybackFullscreen()).toBe(true)
        requestPlaybackFullscreen()
        expect(requestMock).not.toHaveBeenCalled()
    })

    it("soporta fallback webkitRequestFullscreen y webkitExitFullscreen", () => {
        Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null })
        Object.defineProperty(document.documentElement, "requestFullscreen", { configurable: true, value: undefined })
        const webkitReq = vi.fn()
        Object.defineProperty(document.documentElement, "webkitRequestFullscreen", { configurable: true, value: webkitReq })

        requestPlaybackFullscreen()
        expect(webkitReq).toHaveBeenCalledTimes(1)

        Object.defineProperty(document, "webkitFullscreenElement", { configurable: true, value: document.documentElement })
        Object.defineProperty(document, "exitFullscreen", { configurable: true, value: undefined })
        const webkitExit = vi.fn()
        Object.defineProperty(document, "webkitExitFullscreen", { configurable: true, value: webkitExit })

        expect(isPlaybackFullscreen()).toBe(true)
        exitPlaybackFullscreen()
        expect(webkitExit).toHaveBeenCalledTimes(1)
    })

    it("exitPlaybackFullscreen solo sale si está activo y tolera promesas rechazadas", async () => {
        const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
        Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null })
        const exitMock = vi.fn().mockRejectedValue(new Error("rejected"))
        Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exitMock })

        exitPlaybackFullscreen()
        expect(exitMock).not.toHaveBeenCalled()

        Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.documentElement })
        exitPlaybackFullscreen()
        expect(exitMock).toHaveBeenCalledTimes(1)

        await Promise.resolve()
        expect(warnSpy).toHaveBeenCalled()
    })
})
