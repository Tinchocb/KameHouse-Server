import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import React from "react"
import { aniskipQueryKeys } from "@/api/hooks/aniskip.hooks"
import { useSkipTimesStore } from "@/lib/store"
import type { getClientCapabilities } from "./client-capabilities"
import { useNextEpisodePrestage } from "./useNextEpisodePrestage"

const mocks = vi.hoisted(() => ({
    requestData: undefined as unknown,
    lastRequestVars: undefined as Record<string, unknown> | undefined,
    lastRequestEnabled: false,
    shutdownMutate: vi.fn(),
}))

vi.mock("@/api/hooks/mediastream.hooks", () => ({
    useRequestMediastreamMediaContainer: (vars: Record<string, unknown>, enabled: boolean) => {
        mocks.lastRequestVars = vars
        mocks.lastRequestEnabled = enabled
        return { data: enabled ? mocks.requestData : undefined }
    },
    useMediastreamShutdownTranscodeStream: () => ({
        mutate: mocks.shutdownMutate,
    }),
}))

const CAPS: ReturnType<typeof getClientCapabilities> = {
    hevc: true,
    hevc10Bit: false,
    av1: false,
    vp9: true,
    ac3: false,
    eac3: false,
    dts: false,
    matroska: true,
}

function makeWrapper(client: QueryClient) {
    return function Wrapper({ children }: { children: React.ReactNode }) {
        return React.createElement(QueryClientProvider, { client }, children)
    }
}

describe("useNextEpisodePrestage", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        mocks.requestData = undefined
        mocks.lastRequestVars = undefined
        mocks.lastRequestEnabled = false
        mocks.shutdownMutate.mockReset()
        useSkipTimesStore.setState({ seriesSkipTimes: {} })
    })

    afterEach(() => {
        vi.useRealTimers()
        vi.restoreAllMocks()
    })

    it("pre-solicita el container con un standbyClientId y pre-carga el video directo en opEnd", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        client.setQueryData(aniskipQueryKeys.times(5, 10, 2), {
            op: { startTime: 0, endTime: 90 },
        })

        const createdVideos: Array<HTMLVideoElement> = []
        const origCreate = document.createElement.bind(document)
        vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
            const el = origCreate(tagName)
            if (tagName === "video") {
                let srcVal = ""
                Object.defineProperty(el, "load", { value: vi.fn(), configurable: true })
                Object.defineProperty(el, "pause", { value: vi.fn(), configurable: true })
                Object.defineProperty(el, "currentTime", { value: 0, writable: true, configurable: true })
                Object.defineProperty(el, "src", {
                    get: () => srcVal,
                    set: (v: string) => { srcVal = v },
                    configurable: true,
                })
                createdVideos.push(el as HTMLVideoElement)
            }
            return el
        }) as typeof document.createElement)

        mocks.requestData = {
            streamUrl: "/api/v1/mediastream/direct",
            streamType: "direct",
            mediaInfo: { duration: 1400, chapters: [] },
        }

        const baseProps = {
            currentStreamUrl: "/ep1.mkv",
            nextStreamUrl: "/ep2.mkv",
            baseStreamType: "direct",
            isLocal: true,
            shouldPrestage: false,
            clientCapabilities: CAPS,
            nextMalId: 5,
            nextMediaId: 10,
            nextEpisodeNumber: 2,
            autoSkipOpeningEnabled: true,
            mediaFormat: "TV",
        }

        const { result, rerender, unmount } = renderHook(
            (p: typeof baseProps) => useNextEpisodePrestage(p),
            { initialProps: baseProps, wrapper: makeWrapper(client) }
        )

        expect(result.current.standbyReady).toBeNull()
        expect(mocks.lastRequestEnabled).toBe(false)

        rerender({ ...baseProps, shouldPrestage: true })
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })

        expect(mocks.lastRequestEnabled).toBe(true)
        expect(mocks.lastRequestVars?.path).toBe("/ep2.mkv")
        expect(result.current.standbyReady).not.toBeNull()
        const standbyId = result.current.standbyReady?.clientId ?? ""
        expect(standbyId).toMatch(/^standby_/)

        // El <video> oculto busca directamente el fin del opening en loadedmetadata
        expect(createdVideos.length).toBe(1)
        const hiddenVideo = createdVideos[0]
        expect(hiddenVideo.src).toContain(`clientId=${standbyId}`)
        act(() => {
            hiddenVideo.dispatchEvent(new Event("loadedmetadata"))
        })
        expect(hiddenVideo.currentTime).toBe(90)

        // Al adoptarlo, no debe llamar shutdownTranscode sobre el standbyId adoptado
        act(() => {
            result.current.markStandbyAdopted(standbyId)
            result.current.consumeStandby(standbyId)
        })
        expect(result.current.standbyReady).toBeNull()

        unmount()
        expect(mocks.shutdownMutate).not.toHaveBeenCalledWith({ clientId: standbyId })
    })

    it("limpia la sesión standby en el servidor al desmontar si nunca fue adoptada", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        mocks.requestData = {
            streamUrl: "/api/v1/mediastream/transcode/master.m3u8",
            streamType: "transcode",
            mediaInfo: { duration: 1400, chapters: [] },
        }

        const { result, unmount } = renderHook(
            () =>
                useNextEpisodePrestage({
                    currentStreamUrl: "/ep1.mkv",
                    nextStreamUrl: "/ep2.mkv",
                    baseStreamType: "direct",
                    isLocal: true,
                    shouldPrestage: true,
                    clientCapabilities: CAPS,
                    autoSkipOpeningEnabled: false,
                    mediaFormat: "TV",
                }),
            { wrapper: makeWrapper(client) }
        )

        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        const standbyId = result.current.standbyReady?.clientId
        expect(standbyId).toBeDefined()

        unmount()
        expect(mocks.shutdownMutate).toHaveBeenCalledWith({ clientId: standbyId })
    })

    it("respeta nextMediaFormat MOVIE al calcular el offset de pre-búfer", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        const createdVideos: Array<HTMLVideoElement> = []
        const origCreate = document.createElement.bind(document)
        vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
            const el = origCreate(tagName)
            if (tagName === "video") {
                Object.defineProperty(el, "load", { value: vi.fn(), configurable: true })
                Object.defineProperty(el, "pause", { value: vi.fn(), configurable: true })
                Object.defineProperty(el, "currentTime", { value: 0, writable: true, configurable: true })
                Object.defineProperty(el, "src", { value: "", writable: true, configurable: true })
                createdVideos.push(el as HTMLVideoElement)
            }
            return el
        }) as typeof document.createElement)

        mocks.requestData = {
            streamUrl: "/api/v1/mediastream/direct",
            streamType: "direct",
            mediaInfo: { duration: 5400, chapters: [] },
        }

        renderHook(
            () =>
                useNextEpisodePrestage({
                    currentStreamUrl: "/ep194.mkv",
                    nextStreamUrl: "/movie.mkv",
                    baseStreamType: "direct",
                    isLocal: true,
                    shouldPrestage: true,
                    clientCapabilities: CAPS,
                    nextMediaId: 99,
                    nextEpisodeNumber: 1,
                    autoSkipOpeningEnabled: true,
                    mediaFormat: "TV",
                    nextMediaFormat: "MOVIE",
                }),
            { wrapper: makeWrapper(client) }
        )

        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        expect(createdVideos.length).toBe(1)
        act(() => {
            createdVideos[0].dispatchEvent(new Event("loadedmetadata"))
        })
        expect(createdVideos[0].currentTime).toBe(0)
    })

    it("poda los standbyIds adoptados a lo largo de sesiones largas sin disparar shutdownTranscode indebido", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        mocks.requestData = {
            streamUrl: "/api/v1/mediastream/transcode/master.m3u8",
            streamType: "transcode",
            mediaInfo: { duration: 1400, chapters: [] },
        }

        const baseProps = {
            currentStreamUrl: "/ep1.mkv",
            nextStreamUrl: "/ep2.mkv",
            baseStreamType: "transcode",
            isLocal: true,
            shouldPrestage: true,
            clientCapabilities: CAPS,
            autoSkipOpeningEnabled: false,
            mediaFormat: "TV",
        }

        const { result, rerender, unmount } = renderHook(
            (p: typeof baseProps) => useNextEpisodePrestage(p),
            { initialProps: baseProps, wrapper: makeWrapper(client) },
        )

        for (let ep = 2; ep <= 25; ep++) {
            await act(async () => {
                await vi.advanceTimersByTimeAsync(0)
            })
            const id = result.current.standbyReady?.clientId
            if (!id) throw new Error("Falta standby clientId")
            act(() => {
                result.current.consumeStandby(id)
            })
            rerender({
                ...baseProps,
                currentStreamUrl: `/ep${ep}.mkv`,
                nextStreamUrl: `/ep${ep + 1}.mkv`,
            })
        }

        // El último slot (/ep26.mkv) no fue adoptado: solo ese debe cerrarse al desmontar
        await act(async () => {
            await vi.advanceTimersByTimeAsync(0)
        })
        const lastUnadoptedId = result.current.standbyReady?.clientId
        expect(lastUnadoptedId).toBeDefined()

        unmount()
        expect(mocks.shutdownMutate).toHaveBeenCalledTimes(1)
        expect(mocks.shutdownMutate).toHaveBeenCalledWith({ clientId: lastUnadoptedId })
    })
})
