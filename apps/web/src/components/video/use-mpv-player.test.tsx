import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type React from "react"
import { useMpvPlayer } from "./use-mpv-player"
import { usePlayerBackendSync } from "./usePlayerBackendSync"

const mocks = vi.hoisted(() => ({
    sendJsonMessage: vi.fn(),
    saveProgress: vi.fn(),
    onTrackingProgress: vi.fn(),
    resetTracking: vi.fn(),
    onSyncProgress: vi.fn(),
    listeners: new Map<string, Array<(...args: unknown[]) => void>>(),
    mpvPlay: vi.fn(),
    mpvStop: vi.fn(),
    mpvIsAvailable: vi.fn(),
}))

vi.mock("@/hooks/use-websocket", () => ({
    useWebSocket: () => ({ sendJsonMessage: mocks.sendJsonMessage }),
}))
vi.mock("@/api/client/use-api-websocket-url", () => ({
    useApiWebSocketUrl: () => "ws://127.0.0.1:43211/ws",
}))
vi.mock("@/api/hooks/continuity.hooks", () => ({
    useUpdateContinuityWatchHistoryItem: () => ({ mutate: mocks.saveProgress }),
}))
vi.mock("@/api/hooks/useAnimeTracking", () => ({
    useAnimeTracking: () => ({ onProgress: mocks.onTrackingProgress, reset: mocks.resetTracking }),
}))
vi.mock("@/api/hooks/usePlayerProgressSync", () => ({
    usePlayerProgressSync: () => ({ onProgress: mocks.onSyncProgress }),
}))
vi.mock("@/api/hooks/settings.hooks", () => ({
    useGetSettings: () => ({ data: { library: { enableWatchContinuity: true } } }),
}))

describe("useMpvPlayer", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        mocks.sendJsonMessage.mockReset()
        mocks.saveProgress.mockReset()
        mocks.mpvPlay.mockReset().mockResolvedValue(undefined)
        mocks.mpvStop.mockReset().mockResolvedValue(undefined)
        mocks.mpvIsAvailable.mockReset().mockResolvedValue(true)
        mocks.listeners.clear()

        Object.defineProperty(window, "__isTauriDesktop__", { value: true, configurable: true })
        Object.defineProperty(window, "desktop", {
            configurable: true,
            value: {
                on: (ev: string, cb: (...args: unknown[]) => void) => {
                    const list = mocks.listeners.get(ev) ?? []
                    list.push(cb)
                    mocks.listeners.set(ev, list)
                    return () => {
                        const cur = mocks.listeners.get(ev) ?? []
                        mocks.listeners.set(ev, cur.filter((x) => x !== cb))
                    }
                },
                mpv: {
                    isAvailable: mocks.mpvIsAvailable,
                    play: mocks.mpvPlay,
                    stop: mocks.mpvStop,
                },
            },
        })
    })

    afterEach(() => {
        vi.useRealTimers()
        delete (window as unknown as Record<string, unknown>).__isTauriDesktop__
        delete (window as unknown as Record<string, unknown>).desktop
    })

    const emit = (ev: string, payload: unknown) => {
        for (const cb of mocks.listeners.get(ev) ?? []) {
            cb(payload)
        }
    }

    it("envía heartbeat final y marca completado (duration, duration) al terminar en mpv", async () => {
        const onExited = vi.fn()
        const longTitle = "A".repeat(260)
        const { result } = renderHook(() =>
            useMpvPlayer({
                path: "E:\\Anime\\ep1.mkv",
                title: longTitle,
                mediaId: 10,
                episodeNumber: 1,
                onExited,
            })
        )

        let started = false
        await act(async () => {
            started = await result.current.play(0, 1)
        })
        expect(started).toBe(true)
        expect(mocks.mpvPlay).toHaveBeenCalledWith(expect.objectContaining({
            title: "A".repeat(200),
            mediaId: 10,
            episodeNumber: 1,
            audioTrack: 1,
        }))

        act(() => {
            emit("mpv:exited", { currentTime: 1392, duration: 1400, paused: false, mediaId: 10, episodeNumber: 1 })
        })

        expect(mocks.saveProgress).toHaveBeenCalledWith({
            options: expect.objectContaining({
                mediaId: 10,
                episodeNumber: 1,
                currentTime: 1400,
                duration: 1400,
            }),
        })
        expect(mocks.sendJsonMessage).toHaveBeenCalledWith({
            type: "native-player",
            payload: expect.objectContaining({
                eventType: "playback-heartbeat-progress",
                currentTime: 1400,
                duration: 1400,
                progress: 1,
            }),
        })
        expect(onExited).toHaveBeenCalledWith(1392, 1400, { reachedEnd: true, stopRequested: false })
    })

    it("stop() fuerza la salida con el último progreso si el IPC no emite mpv:exited", async () => {
        const onExited = vi.fn()
        const { result } = renderHook(() =>
            useMpvPlayer({
                path: "E:\\Anime\\ep1.mkv",
                mediaId: 10,
                episodeNumber: 2,
                onExited,
            })
        )

        await act(async () => {
            await result.current.play(30)
        })
        act(() => {
            emit("mpv:progress", { currentTime: 420, duration: 1400, paused: false, mediaId: 10, episodeNumber: 2 })
        })
        await act(async () => {
            await result.current.stop()
        })
        act(() => {
            vi.advanceTimersByTime(1500)
        })

        expect(onExited).toHaveBeenCalledWith(420, 1400, { reachedEnd: false, stopRequested: true })
        expect(result.current.isActive).toBe(false)
    })
})

describe("usePlayerBackendSync con reproductor externo activo", () => {
    it("no pisa el progreso guardado por mpv al desmontarse el reproductor web", () => {
        mocks.sendJsonMessage.mockReset()
        mocks.onSyncProgress.mockReset()
        mocks.onTrackingProgress.mockReset()

        const video = { currentTime: 12, duration: 1400 } as unknown as HTMLVideoElement
        const videoRef = { current: video } as React.RefObject<HTMLVideoElement | null>

        const { rerender, unmount } = renderHook(
            ({ externalPlaybackActive }: { externalPlaybackActive: boolean }) =>
                usePlayerBackendSync({
                    videoRef,
                    mediaId: 10,
                    episodeNumber: 1,
                    filepath: "E:\\Anime\\ep1.mkv",
                    resetKey: "http://localhost/ep1.mp4",
                    duration: 1400,
                    externalPlaybackActive,
                    sendJsonMessage: mocks.sendJsonMessage,
                }),
            { initialProps: { externalPlaybackActive: false } }
        )

        rerender({ externalPlaybackActive: true })
        unmount()

        expect(mocks.sendJsonMessage).not.toHaveBeenCalled()
        expect(mocks.onSyncProgress).not.toHaveBeenCalled()
    })
})
