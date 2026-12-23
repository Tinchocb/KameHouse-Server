import type { PropsWithChildren } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { RequestMediastreamMediaContainer_Variables } from "@/api/generated/endpoint.types"
import type { Mediastream_StreamType } from "@/api/generated/types"
import {
    resetMediastreamPreloadCacheForTests,
    usePreloadMediastreamMediaContainer,
    useRequestMediastreamMediaContainer,
} from "./mediastream.hooks"

const mocks = vi.hoisted(() => ({ navigate: vi.fn() }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => mocks.navigate }))

type Variables = Partial<RequestMediastreamMediaContainer_Variables>
const base: Variables = { path: "/episode.mkv", streamType: "direct", clientID: "player-a", force: false, audioStreamIndex: 0 }
const clients: QueryClient[] = []

function setup() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    clients.push(client)
    const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    return { client, wrapper }
}

describe("identidad de la preparación del stream", () => {
    beforeEach(() => {
        vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
            const variables = JSON.parse(String(init?.body)) as Variables
            return new Response(JSON.stringify({ data: {
                filePath: variables.path,
                hash: "episode-hash",
                streamType: "direct",
                streamUrl: `/stream?client=${variables.clientID}`,
                mediaInfo: {},
            } }), { status: 200 })
        }))
    })
    afterEach(() => {
        for (const client of clients) client.clear()
        clients.length = 0
        vi.unstubAllGlobals()
    })

    it("reutiliza la consulta para objetos equivalentes", async () => {
        const { client, wrapper } = setup()
        const view = renderHook(({ variables }) => useRequestMediastreamMediaContainer(variables, true), { wrapper, initialProps: { variables: base } })
        await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
        view.rerender({ variables: { ...base } })
        await act(async () => {})
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(client.getQueryCache().getAll()).toHaveLength(1)
    })

    it.each<[string, Variables]>([
        ["cliente", { clientID: "player-b" }],
        ["audio", { audioStreamIndex: 1 }],
        ["force", { force: true }],
        ["capacidades", { clientCapabilities: { hevc: true, hevc10Bit: false, av1: false, vp9: false, ac3: false, eac3: false, dts: false, matroska: false } }],
    ])("prepara otra sesión al cambiar %s", async (_label, patch) => {
        const { wrapper } = setup()
        const view = renderHook(({ variables }) => useRequestMediastreamMediaContainer(variables, true), { wrapper, initialProps: { variables: base } })
        await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
        view.rerender({ variables: { ...base, ...patch } })
        await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(view.result.current.isSuccess).toBe(true))
        expect(JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body))).toEqual({ ...base, ...patch })
    })

    it("dos reproductores del mismo archivo reciben sesiones independientes", async () => {
        const { wrapper } = setup()
        const view = renderHook(() => ({
            first: useRequestMediastreamMediaContainer(base, true),
            second: useRequestMediastreamMediaContainer({ ...base, clientID: "player-b" }, true),
        }), { wrapper })
        await waitFor(() => {
            expect(view.result.current.first.data?.streamUrl).toBe("/stream?client=player-a")
            expect(view.result.current.second.data?.streamUrl).toBe("/stream?client=player-b")
        })
        expect(fetch).toHaveBeenCalledTimes(2)
    })

    it("vuelve a vincular la sesión tras desmontar y expulsar su caché", async () => {
        const { client, wrapper } = setup()
        const first = renderHook(() => useRequestMediastreamMediaContainer(base, true), { wrapper })
        await waitFor(() => expect(first.result.current.isSuccess).toBe(true))
        first.unmount()
        await waitFor(() => expect(client.getQueryCache().getAll()).toHaveLength(0))
        const second = renderHook(() => useRequestMediastreamMediaContainer(base, true), { wrapper })
        await waitFor(() => expect(second.result.current.isSuccess).toBe(true))
        expect(fetch).toHaveBeenCalledTimes(2)
    })
})

describe("usePreloadMediastreamMediaContainer", () => {
    const preloadBase: {
        path: string
        streamType: Mediastream_StreamType
        audioStreamIndex: number
        preferredAudioLang: string
        warmOnly?: boolean
    } = {
        path: "/episode-1.mkv",
        streamType: "direct",
        audioStreamIndex: 0,
        preferredAudioLang: "",
    }

    beforeEach(() => {
        resetMediastreamPreloadCacheForTests()
    })

    afterEach(() => {
        vi.useRealTimers()
        resetMediastreamPreloadCacheForTests()
        for (const client of clients) client.clear()
        clients.length = 0
        vi.unstubAllGlobals()
    })

    it("deduplica llamadas concurrentes en vuelo reutilizando la misma promesa", async () => {
        let resolveFetch: ((response: Response) => void) | undefined
        const fetchMock = vi.fn(
            () =>
                new Promise<Response>((resolve) => {
                    resolveFetch = resolve
                }),
        )
        vi.stubGlobal("fetch", fetchMock)

        const { wrapper } = setup()
        const first = renderHook(() => usePreloadMediastreamMediaContainer(), { wrapper })
        const second = renderHook(() => usePreloadMediastreamMediaContainer(), { wrapper })

        let p1: Promise<boolean | undefined> | undefined
        let p2: Promise<boolean | undefined> | undefined
        await act(async () => {
            p1 = first.result.current.mutateAsync(preloadBase)
            // warmOnly: false equivale a warmOnly: undefined en la clave estable
            p2 = second.result.current.mutateAsync({ ...preloadBase, warmOnly: false })
        })

        expect(fetchMock).toHaveBeenCalledTimes(1)

        await act(async () => {
            resolveFetch?.(new Response(JSON.stringify({ data: true }), { status: 200 }))
            await Promise.all([p1, p2])
        })

        await expect(p1).resolves.toBe(true)
        await expect(p2).resolves.toBe(true)
        expect(first.result.current.isSuccess).toBe(true)
        expect(second.result.current.isSuccess).toBe(true)
    })

    it("deduplica llamadas repetidas dentro del TTL de 15 s", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: true }), { status: 200 }))
        vi.stubGlobal("fetch", fetchMock)

        const { wrapper } = setup()
        const first = renderHook(() => usePreloadMediastreamMediaContainer(), { wrapper })
        const second = renderHook(() => usePreloadMediastreamMediaContainer(), { wrapper })

        await act(async () => {
            await expect(first.result.current.mutateAsync(preloadBase)).resolves.toBe(true)
        })
        expect(fetchMock).toHaveBeenCalledTimes(1)

        vi.advanceTimersByTime(14_999)

        await act(async () => {
            await expect(second.result.current.mutateAsync({ ...preloadBase, warmOnly: false })).resolves.toBe(true)
        })
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("vuelve a llamar al backend cuando expira el TTL de 15 s", async () => {
        vi.useFakeTimers({ toFake: ["Date"] })
        vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: true }), { status: 200 }))
        vi.stubGlobal("fetch", fetchMock)

        const { wrapper } = setup()
        const view = renderHook(() => usePreloadMediastreamMediaContainer(), { wrapper })

        await act(async () => {
            await view.result.current.mutateAsync(preloadBase)
        })
        expect(fetchMock).toHaveBeenCalledTimes(1)

        vi.advanceTimersByTime(15_000)

        await act(async () => {
            await view.result.current.mutateAsync(preloadBase)
        })
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it.each<[string, Partial<typeof preloadBase>]>([
        ["path", { path: "/episode-2.mkv" }],
        ["streamType", { streamType: "transcode" }],
        ["audioStreamIndex", { audioStreamIndex: 1 }],
        ["preferredAudioLang", { preferredAudioLang: "ja" }],
        ["warmOnly", { warmOnly: true }],
    ])("dispara un nuevo preload al cambiar %s", async (_label, patch) => {
        const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: true }), { status: 200 }))
        vi.stubGlobal("fetch", fetchMock)

        const { wrapper } = setup()
        const view = renderHook(() => usePreloadMediastreamMediaContainer(), { wrapper })

        await act(async () => {
            await view.result.current.mutateAsync(preloadBase)
            await view.result.current.mutateAsync({ ...preloadBase, ...patch })
        })

        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("no cachea errores y limpia el mapa en vuelo tras un fallo", async () => {
        const fetchMock = vi
            .fn()
            .mockResolvedValueOnce(new Response(JSON.stringify({ error: "preload failed" }), { status: 500 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ data: true }), { status: 200 }))
        vi.stubGlobal("fetch", fetchMock)

        const { wrapper } = setup()
        const view = renderHook(() => usePreloadMediastreamMediaContainer(), { wrapper })

        await act(async () => {
            await expect(view.result.current.mutateAsync(preloadBase)).rejects.toThrow()
        })
        expect(fetchMock).toHaveBeenCalledTimes(1)

        await act(async () => {
            await expect(view.result.current.mutateAsync(preloadBase)).resolves.toBe(true)
        })
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })
})
