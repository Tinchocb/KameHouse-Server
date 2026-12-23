import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Anime_Entry, Anime_Episode, Anime_LocalFile } from "@/api/generated/types"
import { useQueueStore, type PlaylistItem } from "@/lib/stores/queue-store"
import { useSeriesPlayback } from "./use-series-playback"

const mocks = vi.hoisted(() => ({
    preloadStream: vi.fn(),
    toastSuccess: vi.fn(),
    toastInfo: vi.fn(),
    toastError: vi.fn(),
}))

vi.mock("@/api/hooks/mediastream.hooks", () => ({
    usePreloadMediastreamMediaContainer: () => ({ mutate: mocks.preloadStream }),
}))

vi.mock("@/api/hooks/settings.hooks", () => ({
    useGetSettings: () => ({ data: { library: { enableWatchContinuity: true } } }),
}))

vi.mock("@/api/hooks/anime_entries.hooks", () => ({
    useGetAnimeEntrySource: () => ({ data: null }),
}))

vi.mock("sonner", () => ({
    toast: { success: mocks.toastSuccess, info: mocks.toastInfo, error: mocks.toastError },
}))

function makeWrapper() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return function Wrapper({ children }: { children: React.ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

function makeEpisode(n: number): Anime_Episode {
    return {
        episodeNumber: n,
        absoluteEpisodeNumber: n,
        titleSpanish: `Episodio ${n}`,
        type: "main",
    } as Anime_Episode
}

function makeLocalFile(n: number, path = `/dbz/${n}.mkv`): Anime_LocalFile {
    return {
        path,
        name: `DBZ ${n}`,
        metadata: { episode: n },
        parsedInfo: { episode: String(n) },
    } as Anime_LocalFile
}

function makeEntry(mediaId = 10, eps = [1, 2, 3, 4]): Anime_Entry {
    return {
        mediaId,
        media: { tmdbId: 12971, idMal: 813, format: "TV" },
        localFiles: eps.map((n) => makeLocalFile(n)),
    } as unknown as Anime_Entry
}

function setupPlayback(overrides: Partial<Parameters<typeof useSeriesPlayback>[0]> = {}) {
    const computedEpisodes = overrides.computedEpisodes ?? [1, 2, 3, 4].map(makeEpisode)
    const entry = overrides.entry === undefined ? makeEntry(10, [1, 2, 3, 4]) : overrides.entry
    const navigate = vi.fn()
    const setSearchParams = vi.fn()
    const refetchContinuity = vi.fn()

    const hook = renderHook(
        () =>
            useSeriesPlayback({
                entry,
                computedEpisodes,
                seriesId: String(entry?.mediaId ?? 10),
                navigate,
                nextSeriesTarget: null,
                continuityData: null,
                refetchContinuity,
                autoplayEp: undefined,
                setSearchParams,
                ...overrides,
            }),
        { wrapper: makeWrapper() },
    )
    return { ...hook, navigate }
}

describe("useSeriesPlayback + Mi Lista / Modo Maratón", () => {
    beforeEach(() => {
        useQueueStore.setState({
            playlistQueue: [],
            currentQueueIndex: -1,
            activeQueuePlayItem: null,
            queueRepeatMode: "off",
        })
        vi.clearAllMocks()
    })

    afterEach(() => {
        useQueueStore.setState({
            playlistQueue: [],
            currentQueueIndex: -1,
            activeQueuePlayItem: null,
            queueRepeatMode: "off",
        })
    })

    it("avanza en orden por la misma serie con syncQueueIndex sin montar GlobalQueuePlayerOverlay", () => {
        const queue: PlaylistItem[] = [
            { id: "/dbz/1.mkv", title: "DBZ", playableUrl: "/dbz/1.mkv", mediaId: 10, episodeNumber: 1, mediaFormat: "TV" },
            { id: "/dbz/3.mkv", title: "DBZ", playableUrl: "/dbz/3.mkv", mediaId: 10, episodeNumber: 3, mediaFormat: "TV" },
        ]
        useQueueStore.setState({ playlistQueue: queue, currentQueueIndex: 0, activeQueuePlayItem: null })

        const { result } = setupPlayback()
        act(() => result.current.handlePlayByNumber(1))

        expect(result.current.playTarget?.episodeNumber).toBe(1)
        expect(result.current.hasNextEpisode).toBe(true)
        expect(result.current.nextLocalFile?.path).toBe("/dbz/3.mkv")

        act(() => result.current.handleNextEpisode())

        expect(result.current.playTarget?.episodeNumber).toBe(3)
        expect(useQueueStore.getState().currentQueueIndex).toBe(1)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()
    })

    it("hace handoff limpio a GlobalQueuePlayerOverlay al cruzar a una película u otra serie", () => {
        const movieItem: PlaylistItem = {
            id: "/movies/broly.mkv",
            title: "Broly",
            subtitle: "Película",
            playableUrl: "/movies/broly.mkv",
            mediaId: 99,
            episodeNumber: 1,
            mediaFormat: "MOVIE",
        }
        const queue: PlaylistItem[] = [
            { id: "/dbz/4.mkv", title: "DBZ", playableUrl: "/dbz/4.mkv", mediaId: 10, episodeNumber: 4, mediaFormat: "TV" },
            movieItem,
        ]
        useQueueStore.setState({ playlistQueue: queue, currentQueueIndex: 0, activeQueuePlayItem: null })

        const { result } = setupPlayback()
        act(() => result.current.handlePlayByNumber(4))

        expect(result.current.hasNextEpisode).toBe(true)
        expect(result.current.nextLocalFile?.path).toBe("/movies/broly.mkv")

        act(() => result.current.handleNextEpisode())

        expect(result.current.playTarget).toBeNull()
        expect(useQueueStore.getState().currentQueueIndex).toBe(1)
        expect(useQueueStore.getState().activeQueuePlayItem).toEqual(movieItem)
    })

    it("al terminar la cola (repeat off) la consume y cae al orden normal de la serie", () => {
        const queue: PlaylistItem[] = [
            { id: "/dbz/2.mkv", title: "DBZ", playableUrl: "/dbz/2.mkv", mediaId: 10, episodeNumber: 2, mediaFormat: "TV" },
        ]
        useQueueStore.setState({ playlistQueue: queue, currentQueueIndex: 0, activeQueuePlayItem: null, queueRepeatMode: "off" })

        const { result } = setupPlayback()
        act(() => result.current.handlePlayByNumber(2))

        expect(result.current.hasNextEpisode).toBe(true)
        expect(result.current.nextLocalFile?.path).toBe("/dbz/3.mkv")

        act(() => result.current.handleNextEpisode())

        expect(useQueueStore.getState().playlistQueue).toEqual([])
        expect(useQueueStore.getState().currentQueueIndex).toBe(-1)
        expect(result.current.playTarget?.episodeNumber).toBe(3)
    })

    it("no secuestra la reproducción normal si currentQueueIndex es -1 aunque haya ítems en Mi Lista", () => {
        const movieItem: PlaylistItem = {
            id: "/movies/broly.mkv",
            title: "Broly",
            playableUrl: "/movies/broly.mkv",
            mediaId: 99,
            episodeNumber: 1,
            mediaFormat: "MOVIE",
        }
        useQueueStore.setState({
            playlistQueue: [
                { id: "/dbz/1.mkv", title: "DBZ", playableUrl: "/dbz/1.mkv", mediaId: 10, episodeNumber: 1, mediaFormat: "TV" },
                movieItem,
            ],
            currentQueueIndex: -1,
            activeQueuePlayItem: null,
        })

        const { result } = setupPlayback()
        act(() => result.current.handlePlayByNumber(1))
        expect(result.current.nextLocalFile?.path).toBe("/dbz/2.mkv")

        act(() => result.current.handleNextEpisode())
        expect(result.current.playTarget?.episodeNumber).toBe(2)
        expect(useQueueStore.getState().playlistQueue).toHaveLength(2)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()
    })

    it("cierra playTarget de inmediato si activeQueuePlayItem toma el control (evita doble player)", () => {
        const movieItem: PlaylistItem = {
            id: "/movies/broly.mkv",
            title: "Broly",
            playableUrl: "/movies/broly.mkv",
            mediaId: 99,
            episodeNumber: 1,
            mediaFormat: "MOVIE",
        }
        useQueueStore.setState({ playlistQueue: [movieItem], currentQueueIndex: -1, activeQueuePlayItem: null })

        const { result } = setupPlayback()
        act(() => result.current.handlePlayByNumber(1))
        expect(result.current.playTarget).not.toBeNull()

        act(() => {
            useQueueStore.getState().setCurrentQueueIndex(0)
        })
        expect(result.current.playTarget).toBeNull()
        expect(useQueueStore.getState().activeQueuePlayItem).toEqual(movieItem)
    })

    it("respeta queueRepeatMode 'one' y 'all' dentro de la cola", () => {
        const queue: PlaylistItem[] = [
            { id: "/dbz/1.mkv", title: "DBZ", playableUrl: "/dbz/1.mkv", mediaId: 10, episodeNumber: 1, mediaFormat: "TV" },
            { id: "/dbz/2.mkv", title: "DBZ", playableUrl: "/dbz/2.mkv", mediaId: 10, episodeNumber: 2, mediaFormat: "TV" },
        ]
        useQueueStore.setState({ playlistQueue: queue, currentQueueIndex: 1, activeQueuePlayItem: null, queueRepeatMode: "one" })

        const { result } = setupPlayback()
        act(() => result.current.handlePlayByNumber(2))
        expect(result.current.playTarget?.replayNonce).toBe(0)
        act(() => result.current.handleNextEpisode())
        expect(result.current.playTarget?.episodeNumber).toBe(2)
        expect(result.current.playTarget?.startTime).toBe(0)
        expect(result.current.playTarget?.replayNonce).toBe(1)

        act(() => {
            useQueueStore.getState().setQueueRepeatMode("all")
        })
        act(() => result.current.handleNextEpisode())
        expect(result.current.playTarget?.episodeNumber).toBe(1)
        expect(result.current.playTarget?.replayNonce).toBe(0)
        expect(useQueueStore.getState().currentQueueIndex).toBe(0)
    })
})
