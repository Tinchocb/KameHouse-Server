import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useMarathonFromHere } from "./use-marathon"
import { usePlayerStore } from "@/lib/stores/player-store"
import { useQueueStore } from "@/lib/stores/queue-store"
import { useUIStore } from "@/lib/stores/ui-store"
import type { VolumeData } from "@/components/chronology/types"

const mocks = vi.hoisted(() => ({
    fetchAnimeEntry: vi.fn(),
    fetchAnimeEntryLocalFiles: vi.fn(),
    chronologyFiles: vi.fn(),
    persistLibraryPatch: vi.fn(),
    toastSuccess: vi.fn(),
    toastInfo: vi.fn(),
    toastError: vi.fn(),
}))

vi.mock("@/lib/server/persist-settings", () => ({
    persistLibraryPatch: mocks.persistLibraryPatch,
}))

vi.mock("@/api/hooks/anime_entries.hooks", () => ({
    fetchAnimeEntry: mocks.fetchAnimeEntry,
    fetchAnimeEntryLocalFiles: mocks.fetchAnimeEntryLocalFiles,
}))

vi.mock("@/api/hooks/library-episode.hooks", () => ({
    chronologyEpisodeFilesQueryOptions: {
        queryKey: ["test-chronology-episode-files"],
        queryFn: mocks.chronologyFiles,
    },
}))

vi.mock("sonner", () => ({
    toast: { success: mocks.toastSuccess, info: mocks.toastInfo, error: mocks.toastError },
}))

function makeVolume(overrides: Partial<VolumeData> = {}): VolumeData {
    return {
        id: "dbz-saiyajin-raditz",
        seriesId: "z",
        seriesTag: "Dragon Ball Z",
        sagaLabel: "Saga Saiyajin",
        mediaId: 10,
        tmdbId: 12971,
        startEpisode: 1,
        endEpisode: 3,
        ...overrides,
    } as VolumeData
}

function makeWrapper() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    return function Wrapper({ children }: { children: React.ReactNode }) {
        return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    }
}

describe("useMarathonFromHere: miniaturas de episodios en Mi Lista", () => {
    beforeEach(() => {
        useQueueStore.setState({ playlistQueue: [], currentQueueIndex: -1, activeQueuePlayItem: null })
        usePlayerStore.setState({ marathonMode: false })
        useUIStore.setState({ globalQueueOpen: false })
        mocks.fetchAnimeEntry.mockReset()
        mocks.fetchAnimeEntryLocalFiles.mockReset()
        mocks.chronologyFiles.mockReset()
        mocks.persistLibraryPatch.mockReset()
        mocks.toastSuccess.mockReset()
        mocks.toastInfo.mockReset()
        mocks.toastError.mockReset()
    })

    afterEach(() => {
        useQueueStore.setState({ playlistQueue: [], currentQueueIndex: -1, activeQueuePlayItem: null })
    })

    it("asigna still de Anime_Entry, still de cronología y video-thumbnail según disponibilidad, con respaldo de saga", async () => {
        mocks.fetchAnimeEntry.mockResolvedValue({
            mediaId: 10,
            media: { tmdbId: 12971 },
            episodes: [
                {
                    episodeNumber: 1,
                    absoluteEpisodeNumber: 1,
                    episodeMetadata: { image: "https://image.tmdb.org/t/p/w780/ep1.jpg" },
                },
                {
                    episodeNumber: 2,
                    absoluteEpisodeNumber: 2,
                    episodeMetadata: { image: "" },
                },
            ],
            localFiles: [
                { path: "/dbz/01.mkv", metadata: { episode: 1 }, parsedInfo: { episode: "1" }, fileModTime: 1000, fileSize: 5000 },
                // metadata.episode en 0 (valor cero de Go): debe tomar parsedInfo.episode
                { path: "/dbz/02.mkv", metadata: { episode: 0 }, parsedInfo: { episode: "2" }, fileModTime: 2000, fileSize: 6000 },
                { path: "/dbz/03.mkv", metadata: { episode: 3 }, parsedInfo: { episode: "3" }, fileModTime: 3000, fileSize: 7000 },
            ],
        })
        mocks.chronologyFiles.mockResolvedValue([
            { tmdbId: 12971, absoluteEpisode: 2, hasImage: true, path: "https://image.tmdb.org/t/p/w780/ep2-chrono.jpg" },
        ])

        const volume = makeVolume()
        const { result } = renderHook(() => useMarathonFromHere([volume], new Map()), {
            wrapper: makeWrapper(),
        })

        await act(async () => {
            await result.current.startMarathon(volume)
        })

        const queue = useQueueStore.getState().playlistQueue
        expect(queue).toHaveLength(3)
        expect(queue[0]).toMatchObject({
            episodeNumber: 1,
            thumbnail: "https://image.tmdb.org/t/p/w780/ep1.jpg",
            fallbackThumbnail: "/sagas/saiyajin.webp",
        })
        expect(queue[1]).toMatchObject({
            episodeNumber: 2,
            thumbnail: "https://image.tmdb.org/t/p/w780/ep2-chrono.jpg",
            fallbackThumbnail: "/sagas/saiyajin.webp",
        })
        expect(queue[2].episodeNumber).toBe(3)
        expect(queue[2].thumbnail).toContain("/api/v1/video-thumbnail?path=%2Fdbz%2F03.mkv")
        expect(queue[2].fallbackThumbnail).toBe("/sagas/saiyajin.webp")
    })

    it("cae a fetchAnimeEntryLocalFiles + video-thumbnail si fetchAnimeEntry falla", async () => {
        mocks.fetchAnimeEntry.mockRejectedValue(new Error("boom"))
        mocks.chronologyFiles.mockResolvedValue([])
        mocks.fetchAnimeEntryLocalFiles.mockResolvedValue([
            { path: "gdrive://abc/dbz01.mkv", metadata: { episode: 1 }, parsedInfo: { episode: "1" } },
        ])

        const volume = makeVolume({ id: "dbz-namek-viaje-llegada", startEpisode: 1, endEpisode: 1 })
        const { result } = renderHook(() => useMarathonFromHere([volume], new Map()), {
            wrapper: makeWrapper(),
        })

        await act(async () => {
            await result.current.startMarathon(volume)
        })

        const queue = useQueueStore.getState().playlistQueue
        expect(queue).toHaveLength(1)
        expect(queue[0].thumbnail).toContain("/api/v1/video-thumbnail?path=gdrive%3A%2F%2Fabc%2Fdbz01.mkv")
        expect(queue[0].fallbackThumbnail).toBe("/sagas/namek-freezer.webp")
    })

    it("omite lapsos marcados con episodesCount 0 (relleno omitido en Kai) sin consultar archivos", async () => {
        const omitted = makeVolume({ id: "dbz-garlic-jr", episodesCount: 0, startEpisode: undefined, endEpisode: undefined })
        const { result } = renderHook(() => useMarathonFromHere([omitted], new Map()), {
            wrapper: makeWrapper(),
        })
        await act(async () => {
            await result.current.startMarathon(omitted)
        })
        expect(mocks.fetchAnimeEntry).not.toHaveBeenCalled()
        expect(mocks.toastInfo).toHaveBeenCalledWith(expect.stringContaining("Kai"), expect.any(Object))
    })

    it("en modo append preserva la reproducción activa, propaga malId y Empezar maratón cierra el sidebar", async () => {
        const existingItem = {
            id: "/other/1.mkv",
            title: "DB Clásico",
            playableUrl: "/other/1.mkv",
            mediaId: 5,
            episodeNumber: 1,
        }
        useQueueStore.setState({
            playlistQueue: [existingItem],
            currentQueueIndex: 0,
            activeQueuePlayItem: existingItem,
        })
        mocks.fetchAnimeEntry.mockResolvedValue({
            mediaId: 10,
            media: { tmdbId: 12971, idMal: 813 },
            episodes: [],
            localFiles: [{ path: "/dbz/01.mkv", metadata: { episode: 1 } }],
        })
        mocks.chronologyFiles.mockResolvedValue([])

        const volume = makeVolume({ startEpisode: 1, endEpisode: 1 })
        const { result } = renderHook(() => useMarathonFromHere([volume], new Map()), {
            wrapper: makeWrapper(),
        })
        await act(async () => {
            await result.current.startMarathon(volume)
        })
        act(() => {
            result.current.resolvePending("append")
        })

        const state = useQueueStore.getState()
        expect(state.playlistQueue).toHaveLength(2)
        expect(state.playlistQueue[1].malId).toBe(813)
        expect(state.currentQueueIndex).toBe(0)
        expect(state.activeQueuePlayItem).toEqual(existingItem)
        expect(useUIStore.getState().globalQueueOpen).toBe(true)

        const toastCall = mocks.toastSuccess.mock.calls.at(-1)
        const action = toastCall?.[1]?.action
        expect(action).toBeDefined()
        act(() => {
            action.onClick()
        })
        expect(useQueueStore.getState().currentQueueIndex).toBe(1)
        expect(useUIStore.getState().globalQueueOpen).toBe(false)
        expect(usePlayerStore.getState().marathonMode).toBe(true)
        expect(mocks.persistLibraryPatch).toHaveBeenCalledWith({ marathonMode: true })
    })
})
