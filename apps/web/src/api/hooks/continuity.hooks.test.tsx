import type { PropsWithChildren } from "react"
import { act, renderHook, waitFor } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Continuity_WatchHistory, Continuity_WatchHistoryItemResponse } from "@/api/generated/types"
import { continuityQueryKeys } from "@/lib/query-keys"
import {
    useGetContinuityWatchHistory,
    useGetContinuityWatchHistoryItem,
    useUpdateContinuityWatchHistoryItem,
} from "./continuity.hooks"

const clients: QueryClient[] = []

function setup() {
    const client = new QueryClient({
        defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
        },
    })
    clients.push(client)
    const wrapper = ({ children }: PropsWithChildren) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    return { client, wrapper }
}

function getMethod(init?: RequestInit): string {
    return (init?.method ?? "GET").toUpperCase()
}

describe("useUpdateContinuityWatchHistoryItem", () => {
    beforeEach(() => {
        localStorage.clear()
    })

    afterEach(() => {
        for (const client of clients) client.clear()
        clients.length = 0
        localStorage.clear()
        vi.unstubAllGlobals()
        vi.restoreAllMocks()
    })

    it("con background: true actualiza la caché in-place tras PATCH y NO dispara refetch GET activo", async () => {
        const initialTimeAdded = "2026-01-01T00:00:00.000Z"
        const initialItemResponse: Continuity_WatchHistoryItemResponse = {
            found: true,
            item: {
                kind: "mediastream",
                filepath: "/ep1.mkv",
                mediaId: 7,
                episodeNumber: 1,
                currentTime: 30,
                duration: 1400,
                timeAdded: initialTimeAdded,
                timeUpdated: initialTimeAdded,
            },
        }
        const initialHistory: Continuity_WatchHistory = {
            7: {
                kind: "mediastream",
                filepath: "/ep1.mkv",
                mediaId: 7,
                episodeNumber: 1,
                currentTime: 30,
                duration: 1400,
                timeAdded: initialTimeAdded,
                timeUpdated: initialTimeAdded,
            },
        }

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            const method = getMethod(init)
            if (method === "GET" && url.includes("/api/v1/continuity/item/7")) {
                return new Response(JSON.stringify({ data: initialItemResponse }), { status: 200 })
            }
            if (method === "GET" && url.includes("/api/v1/continuity/history")) {
                return new Response(JSON.stringify({ data: initialHistory }), { status: 200 })
            }
            if (method === "PATCH" && url.includes("/api/v1/continuity/item")) {
                return new Response(JSON.stringify({ data: true }), { status: 200 })
            }
            throw new Error(`Unexpected request: ${method} ${url}`)
        })
        vi.stubGlobal("fetch", fetchMock)

        const { client, wrapper } = setup()
        const view = renderHook(
            () => ({
                item: useGetContinuityWatchHistoryItem(7),
                history: useGetContinuityWatchHistory(),
                update: useUpdateContinuityWatchHistoryItem({ background: true }),
            }),
            { wrapper },
        )

        await waitFor(() => {
            expect(view.result.current.item.isSuccess).toBe(true)
            expect(view.result.current.history.isSuccess).toBe(true)
        })

        const getCallsBeforePatch = fetchMock.mock.calls.filter(([, init]) => getMethod(init) === "GET").length
        expect(getCallsBeforePatch).toBe(2)

        await act(async () => {
            await view.result.current.update.mutateAsync({
                options: {
                    mediaId: 7,
                    episodeNumber: 2,
                    currentTime: 240,
                    duration: 1400,
                    filepath: "/ep2.mkv",
                    kind: "mediastream",
                },
            })
        })

        const getCallsAfterPatch = fetchMock.mock.calls.filter(([, init]) => getMethod(init) === "GET").length
        const patchCalls = fetchMock.mock.calls.filter(([, init]) => getMethod(init) === "PATCH").length
        expect(patchCalls).toBe(1)
        expect(getCallsAfterPatch).toBe(2)

        await waitFor(() => {
            expect(view.result.current.item.data?.item).toMatchObject({
                mediaId: 7,
                episodeNumber: 2,
                currentTime: 240,
                duration: 1400,
                filepath: "/ep2.mkv",
                timeAdded: initialTimeAdded,
            })
            expect(view.result.current.history.data?.[7]).toMatchObject({
                mediaId: 7,
                episodeNumber: 2,
                currentTime: 240,
                duration: 1400,
                filepath: "/ep2.mkv",
                timeAdded: initialTimeAdded,
            })
        })

        const cachedItem = client.getQueryData<Continuity_WatchHistoryItemResponse>(continuityQueryKeys.item(7))
        expect(cachedItem?.found).toBe(true)
        expect(cachedItem?.item?.currentTime).toBe(240)
    })

    it("con background: true actualiza un item previamente no encontrado sin crear entradas huérfanas para queries ausentes", async () => {
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            const method = getMethod(init)
            if (method === "PATCH" && url.includes("/api/v1/continuity/item")) {
                return new Response(JSON.stringify({ data: true }), { status: 200 })
            }
            throw new Error(`Unexpected request: ${method} ${url}`)
        })
        vi.stubGlobal("fetch", fetchMock)

        const { client, wrapper } = setup()
        client.setQueryData<Continuity_WatchHistoryItemResponse>(continuityQueryKeys.item(11), {
            found: false,
            item: null,
        })

        const view = renderHook(() => useUpdateContinuityWatchHistoryItem({ background: true }), { wrapper })

        await act(async () => {
            await view.result.current.mutateAsync({
                options: {
                    mediaId: 11,
                    episodeNumber: 1,
                    currentTime: 90,
                    duration: 1200,
                    filepath: "/ep1.mkv",
                    kind: "mediastream",
                },
            })
        })

        expect(client.getQueryData<Continuity_WatchHistoryItemResponse>(continuityQueryKeys.item(11))).toMatchObject({
            found: true,
            item: {
                mediaId: 11,
                episodeNumber: 1,
                currentTime: 90,
                duration: 1200,
                filepath: "/ep1.mkv",
            },
        })
        expect(client.getQueryData(continuityQueryKeys.history())).toBeUndefined()
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("con background: false invalida y dispara refetch GET activo normalmente", async () => {
        let currentTime = 30
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input)
            const method = getMethod(init)
            if (method === "GET" && url.includes("/api/v1/continuity/item/7")) {
                return new Response(
                    JSON.stringify({
                        data: {
                            found: true,
                            item: {
                                kind: "mediastream",
                                filepath: "/ep1.mkv",
                                mediaId: 7,
                                episodeNumber: 1,
                                currentTime,
                                duration: 1400,
                                timeAdded: "2026-01-01T00:00:00.000Z",
                                timeUpdated: "2026-01-01T00:00:00.000Z",
                            },
                        },
                    }),
                    { status: 200 },
                )
            }
            if (method === "GET" && url.includes("/api/v1/continuity/history")) {
                return new Response(
                    JSON.stringify({
                        data: {
                            7: {
                                kind: "mediastream",
                                filepath: "/ep1.mkv",
                                mediaId: 7,
                                episodeNumber: 1,
                                currentTime,
                                duration: 1400,
                                timeAdded: "2026-01-01T00:00:00.000Z",
                                timeUpdated: "2026-01-01T00:00:00.000Z",
                            },
                        },
                    }),
                    { status: 200 },
                )
            }
            if (method === "PATCH" && url.includes("/api/v1/continuity/item")) {
                currentTime = 500
                return new Response(JSON.stringify({ data: true }), { status: 200 })
            }
            throw new Error(`Unexpected request: ${method} ${url}`)
        })
        vi.stubGlobal("fetch", fetchMock)

        const { wrapper } = setup()
        const view = renderHook(
            () => ({
                item: useGetContinuityWatchHistoryItem(7),
                history: useGetContinuityWatchHistory(),
                update: useUpdateContinuityWatchHistoryItem({ background: false }),
            }),
            { wrapper },
        )

        await waitFor(() => {
            expect(view.result.current.item.isSuccess).toBe(true)
            expect(view.result.current.history.isSuccess).toBe(true)
        })
        expect(fetchMock.mock.calls.filter(([, init]) => getMethod(init) === "GET")).toHaveLength(2)

        await act(async () => {
            await view.result.current.update.mutateAsync({
                options: {
                    mediaId: 7,
                    episodeNumber: 1,
                    currentTime: 500,
                    duration: 1400,
                    filepath: "/ep1.mkv",
                    kind: "mediastream",
                },
            })
        })

        await waitFor(() => {
            expect(fetchMock.mock.calls.filter(([, init]) => getMethod(init) === "GET")).toHaveLength(4)
            expect(view.result.current.item.data?.item?.currentTime).toBe(500)
            expect(view.result.current.history.data?.[7]?.currentTime).toBe(500)
        })
    })
})
