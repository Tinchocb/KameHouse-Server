import React from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import type { Anime_LibraryCollection } from "@/api/generated/types"
import { continuityQueryKeys } from "@/lib/query-keys"
import { useQueueStore, type PlaylistItem } from "@/lib/stores/queue-store"
import type { VideoPlayerProps } from "./player"
import { GlobalQueuePlayerOverlay, resolveQueueNavigation } from "./global-queue-player-overlay"

const mocks = vi.hoisted(() => ({
    playerPropsHistory: [] as VideoPlayerProps[],
    playerMountCount: 0,
    playerUnmountCount: 0,
    preloadStream: vi.fn(),
    continuityData: {} as Record<number, { data: { item: { mediaId: number; episodeNumber: number; currentTime: number; duration: number } | null; found: boolean } | undefined; isPending: boolean }>,
    continuityCalls: [] as number[],
    entriesById: {} as Record<string, unknown>,
    getAnimeEntryCalls: [] as (string | null)[],
    libraryCollection: undefined as Anime_LibraryCollection | undefined,
    libraryCollectionLoading: false,
    collectionVersion: 0,
    collectionListeners: new Set<() => void>(),
    enableWatchContinuity: true,
}))

function setMockLibraryCollection(
    data: Anime_LibraryCollection | undefined,
    isLoading = false,
) {
    mocks.libraryCollection = data
    mocks.libraryCollectionLoading = isLoading
    mocks.collectionVersion += 1
    for (const listener of mocks.collectionListeners) listener()
}

vi.mock("@/components/video/prewarm", () => ({
    getPrewarmedVideoPlayer: () => null,
}))

vi.mock("@/components/video/player", () => ({
    VideoPlayer: function MockVideoPlayer(props: VideoPlayerProps) {
        mocks.playerPropsHistory.push(props)
        React.useEffect(() => {
            mocks.playerMountCount += 1
            return () => {
                mocks.playerUnmountCount += 1
            }
        }, [])
        return <div data-testid="mock-video-player" data-stream={props.streamUrl} />
    },
}))

vi.mock("@/api/hooks/mediastream.hooks", () => ({
    usePreloadMediastreamMediaContainer: () => ({ mutate: mocks.preloadStream }),
}))

vi.mock("@/api/hooks/settings.hooks", () => ({
    useGetSettings: () => ({
        data: { library: { enableWatchContinuity: mocks.enableWatchContinuity } },
    }),
}))

vi.mock("@/api/hooks/continuity.hooks", () => ({
    useGetContinuityWatchHistoryItem: (id: number) => {
        mocks.continuityCalls.push(id)
        const entry = mocks.continuityData[id]
        return entry ?? { data: { item: null, found: false }, isPending: false }
    },
}))

vi.mock("@/api/hooks/anime_entries.hooks", () => ({
    useGetAnimeEntry: (id: string | null) => {
        mocks.getAnimeEntryCalls.push(id)
        return {
            data: id ? (mocks.entriesById[id] ?? null) : null,
        }
    },
}))

vi.mock("@/api/hooks/anime_collection.hooks", () => ({
    useGetLibraryCollection: () => {
        React.useSyncExternalStore(
            (cb) => {
                mocks.collectionListeners.add(cb)
                return () => {
                    mocks.collectionListeners.delete(cb)
                }
            },
            () => mocks.collectionVersion,
        )
        return {
            data: mocks.libraryCollection,
            isLoading: mocks.libraryCollectionLoading,
        }
    },
}))

vi.mock("@/lib/helpers/transitions", () => ({
    startViewTransition: (cb: () => void) => cb(),
}))

function resetState() {
    useQueueStore.setState({
        playlistQueue: [],
        currentQueueIndex: -1,
        activeQueuePlayItem: null,
        queueRepeatMode: "off",
        queueOpenSignal: 0,
    })
    mocks.playerPropsHistory = []
    mocks.playerMountCount = 0
    mocks.playerUnmountCount = 0
    mocks.preloadStream.mockReset()
    mocks.continuityData = {}
    mocks.continuityCalls = []
    mocks.entriesById = {}
    mocks.getAnimeEntryCalls = []
    mocks.libraryCollection = undefined
    mocks.libraryCollectionLoading = false
    mocks.collectionVersion = 0
    mocks.collectionListeners.clear()
    mocks.enableWatchContinuity = true
}

function renderOverlay() {
    const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    })
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries")
    const view = render(
        <QueryClientProvider client={queryClient}>
            <GlobalQueuePlayerOverlay />
        </QueryClientProvider>,
    )
    return { ...view, queryClient, invalidateSpy }
}

const ep1: PlaylistItem = {
    id: "/dbz/01.mkv",
    title: "Dragon Ball Z",
    subtitle: "Episodio 1",
    playableUrl: "/dbz/01.mkv",
    thumbnail: "/thumb/1.jpg",
    mediaId: 10,
    episodeNumber: 1,
    malId: 813,
    mediaFormat: "TV",
}

const ep2: PlaylistItem = {
    id: "/dbz/02.mkv",
    title: "Dragon Ball Z",
    subtitle: "Episodio 2",
    playableUrl: "/dbz/02.mkv",
    thumbnail: "/thumb/2.jpg",
    mediaId: 10,
    episodeNumber: 2,
    malId: 813,
    mediaFormat: "TV",
}

const movieItem: PlaylistItem = {
    id: 99,
    title: "Dragon Ball Super: Broly",
    subtitle: "Película",
    playableUrl: "gdrive://abc123/broly.mkv",
    thumbnail: "/thumb/broly.jpg",
    mediaId: 99,
    malId: 36946,
    mediaFormat: "MOVIE",
}

describe("resolveQueueNavigation", () => {
    it("no salta a playlistQueue[0] cuando currentQueueIndex === -1 en repeat off o all", () => {
        const offNav = resolveQueueNavigation(movieItem, [ep1, ep2], -1, "off")
        expect(offNav.hasQueuePosition).toBe(false)
        expect(offNav.nextItem).toBeNull()
        expect(offNav.hasNext).toBe(false)
        expect(offNav.previousItem).toBeNull()
        expect(offNav.hasPrevious).toBe(false)

        const allNav = resolveQueueNavigation(movieItem, [ep1, ep2], -1, "all")
        expect(allNav.nextItem).toBeNull()
        expect(allNav.hasNext).toBe(false)
        expect(allNav.hasPrevious).toBe(false)

        const oneNav = resolveQueueNavigation(movieItem, [ep1, ep2], -1, "one")
        expect(oneNav.nextItem).toEqual(movieItem)
        expect(oneNav.hasNext).toBe(true)
        expect(oneNav.hasPrevious).toBe(false)
    })

    it("resuelve siguiente y anterior correctamente en repeat off, all y one", () => {
        const mid = resolveQueueNavigation(ep2, [ep1, ep2], 1, "off")
        expect(mid.hasNext).toBe(false)
        expect(mid.previousItem).toEqual(ep1)
        expect(mid.hasPrevious).toBe(true)

        const wrapNext = resolveQueueNavigation(ep2, [ep1, ep2], 1, "all")
        expect(wrapNext.nextItem).toEqual(ep1)
        expect(wrapNext.hasNext).toBe(true)

        const wrapPrev = resolveQueueNavigation(ep1, [ep1, ep2], 0, "all")
        expect(wrapPrev.previousItem).toEqual(ep2)
        expect(wrapPrev.hasPrevious).toBe(true)

        const singleRepeatAll = resolveQueueNavigation(ep1, [ep1], 0, "all")
        expect(singleRepeatAll.hasNext).toBe(true)
        expect(singleRepeatAll.hasPrevious).toBe(false)
    })
})

describe("GlobalQueuePlayerOverlay", () => {
    beforeEach(resetState)
    afterEach(() => {
        cleanup()
        resetState()
    })

    it("no monta el reproductor ni consulta streams cuando activeQueuePlayItem es null", () => {
        const { queryByTestId } = renderOverlay()
        expect(queryByTestId("mock-video-player")).toBeNull()
        expect(mocks.preloadStream).not.toHaveBeenCalled()
    })

    it("pasa continuidad, metadata del siguiente episodio, episodes y preload al montar", async () => {
        mocks.continuityData[10] = {
            data: { item: { mediaId: 10, episodeNumber: 1, currentTime: 320, duration: 1440 }, found: true },
            isPending: false,
        }
        mocks.entriesById["10"] = {
            mediaId: 10,
            media: { tmdbId: 12971, idMal: 813, format: "TV", bannerImage: "/banner.jpg" },
            episodes: [
                { episodeNumber: 1, absoluteEpisodeNumber: 1, titleSpanish: "Mini Goku", watched: false },
                { episodeNumber: 2, absoluteEpisodeNumber: 2, titleSpanish: "El hermano", watched: false },
            ],
            localFiles: [
                { path: "/dbz/01.mkv", metadata: { episode: 1 } },
                { path: "/dbz/02.mkv", metadata: { episode: 2 } },
            ],
        }
        useQueueStore.setState({
            playlistQueue: [ep1, ep2],
            currentQueueIndex: 0,
            activeQueuePlayItem: ep1,
        })

        renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())
        const latest = mocks.playerPropsHistory.at(-1)
        expect(latest).toBeDefined()
        expect(latest).toMatchObject({
            streamUrl: "/dbz/01.mkv",
            streamType: "direct",
            title: "Dragon Ball Z",
            episodeLabel: "Episodio 1",
            episodeNumber: 1,
            initialProgressSeconds: 320,
            isInitialProgressPending: false,
            mediaId: 10,
            malId: 813,
            mediaFormat: "TV",
            nextStreamUrl: "/dbz/02.mkv",
            nextEpisodeTitle: "Episodio 2",
            nextEpisodeNumber: 2,
            nextEpisodeImage: "/thumb/2.jpg",
            nextMediaId: 10,
            nextMalId: 813,
            nextMediaFormat: "TV",
            hasNextEpisode: true,
            hasPreviousEpisode: false,
            replayNonce: 0,
        })
        expect(latest?.episodes).toHaveLength(2)
        await waitFor(() => {
            expect(mocks.preloadStream).toHaveBeenCalledWith(
                {
                    path: "/dbz/01.mkv",
                    streamType: "direct",
                    audioStreamIndex: 0,
                    preferredAudioLang: "",
                },
                expect.objectContaining({
                    onSuccess: expect.any(Function),
                    onError: expect.any(Function),
                }),
            )
        })
        expect(mocks.preloadStream).toHaveBeenCalledWith(
            {
                path: "/dbz/02.mkv",
                streamType: "direct",
                audioStreamIndex: 0,
                preferredAudioLang: "",
            },
            expect.objectContaining({
                onSuccess: expect.any(Function),
                onError: expect.any(Function),
            }),
        )
    })

    it("mantiene VideoPlayer montado en transiciones y repeat-one sin perder continuity en el siguiente ítem", async () => {
        mocks.continuityData[10] = {
            data: { item: { mediaId: 10, episodeNumber: 1, currentTime: 240, duration: 1400 }, found: true },
            isPending: false,
        }
        mocks.continuityData[99] = {
            data: { item: { mediaId: 99, episodeNumber: 1, currentTime: 1800, duration: 6000 }, found: true },
            isPending: false,
        }
        useQueueStore.setState({
            playlistQueue: [ep1, movieItem],
            currentQueueIndex: 0,
            activeQueuePlayItem: ep1,
            queueRepeatMode: "one",
        })

        renderOverlay()
        await waitFor(() => expect(mocks.playerMountCount).toBe(1))
        expect(mocks.playerPropsHistory.at(-1)?.initialProgressSeconds).toBe(240)
        expect(mocks.playerPropsHistory.at(-1)?.replayNonce).toBe(0)

        // Trigger repeat-one
        act(() => {
            mocks.playerPropsHistory.at(-1)?.onNextEpisode?.()
        })
        expect(mocks.playerMountCount).toBe(1)
        expect(mocks.playerUnmountCount).toBe(0)
        expect(mocks.playerPropsHistory.at(-1)?.replayNonce).toBe(1)
        expect(mocks.playerPropsHistory.at(-1)?.initialProgressSeconds).toBe(0)

        // Switch repeat off and advance to movieItem (which omits episodeNumber -> defaults to 1)
        act(() => {
            useQueueStore.getState().setQueueRepeatMode("off")
        })
        act(() => {
            mocks.playerPropsHistory.at(-1)?.onNextEpisode?.()
        })

        expect(mocks.playerMountCount).toBe(1)
        expect(mocks.playerUnmountCount).toBe(0)
        expect(useQueueStore.getState().currentQueueIndex).toBe(1)
        expect(mocks.playerPropsHistory.at(-1)).toMatchObject({
            streamUrl: "gdrive://abc123/broly.mkv",
            episodeNumber: 1,
            initialProgressSeconds: 1800,
            replayNonce: 0,
            hasNextEpisode: false,
            hasPreviousEpisode: true,
        })
    })

    it("al terminar la cola (o cuando idx === -1) cierra el overlay sin borrar Mi Lista", async () => {
        useQueueStore.setState({
            playlistQueue: [ep1, ep2],
            currentQueueIndex: -1,
            activeQueuePlayItem: movieItem,
            queueRepeatMode: "off",
        })

        renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())
        const props = mocks.playerPropsHistory.at(-1)
        expect(props?.hasNextEpisode).toBe(false)
        expect(props?.nextStreamUrl).toBeUndefined()

        act(() => {
            props?.onNextEpisode?.()
        })
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()
        expect(useQueueStore.getState().playlistQueue).toHaveLength(2)
    })

    it("onPreviousEpisode retrocede en la cola y onClose invalida continuidad y ficha", async () => {
        useQueueStore.setState({
            playlistQueue: [ep1, ep2],
            currentQueueIndex: 1,
            activeQueuePlayItem: ep2,
        })

        const { invalidateSpy } = renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())
        act(() => {
            mocks.playerPropsHistory.at(-1)?.onPreviousEpisode?.()
        })
        expect(useQueueStore.getState().currentQueueIndex).toBe(0)
        expect(useQueueStore.getState().activeQueuePlayItem).toEqual(ep1)

        act(() => {
            mocks.playerPropsHistory.at(-1)?.onClose()
        })
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: continuityQueryKeys.history() })
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: continuityQueryKeys.item(10) })
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key, "10"] })
    })

    it("onSelectEpisode salta al episodio en la cola si existe o lo reproduce desde localFiles", async () => {
        mocks.entriesById["10"] = {
            mediaId: 10,
            media: { tmdbId: 12971, idMal: 813, format: "TV", bannerImage: "/banner.jpg" },
            episodes: [
                { episodeNumber: 1, absoluteEpisodeNumber: 1, titleSpanish: "Ep 1" },
                { episodeNumber: 2, absoluteEpisodeNumber: 2, titleSpanish: "Ep 2" },
                { episodeNumber: 3, absoluteEpisodeNumber: 3, titleSpanish: "Ep 3" },
            ],
            localFiles: [
                { path: "/dbz/01.mkv", metadata: { episode: 1 } },
                { path: "/dbz/02.mkv", metadata: { episode: 2 } },
                { path: "/dbz/03.mkv", metadata: { episode: 3 } },
            ],
        }
        useQueueStore.setState({
            playlistQueue: [ep1, ep2],
            currentQueueIndex: 0,
            activeQueuePlayItem: ep1,
        })

        renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())

        act(() => {
            mocks.playerPropsHistory.at(-1)?.onSelectEpisode?.(2)
        })
        expect(useQueueStore.getState().currentQueueIndex).toBe(1)
        expect(useQueueStore.getState().activeQueuePlayItem).toEqual(ep2)

        act(() => {
            mocks.playerPropsHistory.at(-1)?.onSelectEpisode?.(3)
        })
        expect(useQueueStore.getState().currentQueueIndex).toBe(-1)
        expect(useQueueStore.getState().activeQueuePlayItem).toMatchObject({
            playableUrl: "/dbz/03.mkv",
            mediaId: 10,
            episodeNumber: 3,
        })
    })

    it("señala isInitialProgressPending mientras continuity está pendiente y no aplica si enableWatchContinuity es false", async () => {
        mocks.continuityData[10] = { data: undefined, isPending: true }
        useQueueStore.setState({
            playlistQueue: [ep1],
            currentQueueIndex: 0,
            activeQueuePlayItem: ep1,
        })

        const view = renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())
        expect(mocks.playerPropsHistory.at(-1)?.isInitialProgressPending).toBe(true)
        expect(mocks.playerPropsHistory.at(-1)?.initialProgressSeconds).toBeUndefined()

        mocks.enableWatchContinuity = false
        mocks.continuityData[10] = {
            data: { item: { mediaId: 10, episodeNumber: 1, currentTime: 300, duration: 1400 }, found: true },
            isPending: false,
        }
        act(() => {
            useQueueStore.setState({ queueRepeatMode: "all" })
        })
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)?.isInitialProgressPending).toBe(false))
        expect(mocks.playerPropsHistory.at(-1)?.initialProgressSeconds).toBeUndefined()
        view.unmount()
    })

    it("permite reintentar el preload de una ruta si el intento previo falló y no re-dispara si tuvo éxito", async () => {
        let failFirstForEp2 = true
        mocks.preloadStream.mockImplementation(
            (vars: { path: string }, callbacks?: { onSuccess?: () => void; onError?: (err: Error) => void }) => {
                if (vars.path === "/dbz/02.mkv" && failFirstForEp2) {
                    failFirstForEp2 = false
                    callbacks?.onError?.(new Error("transient network error"))
                    return
                }
                callbacks?.onSuccess?.()
            },
        )

        useQueueStore.setState({
            playlistQueue: [ep1, ep2],
            currentQueueIndex: 0,
            activeQueuePlayItem: ep1,
        })

        renderOverlay()
        await waitFor(() => expect(mocks.preloadStream).toHaveBeenCalledTimes(2))

        // Al avanzar a ep2: ep1 ya se confirmó con onSuccess (no se re-precarga), pero ep2 falló y sí se reintenta
        act(() => {
            useQueueStore.getState().setCurrentQueueIndex(1)
        })
        await waitFor(() => expect(mocks.preloadStream).toHaveBeenCalledTimes(3))
        expect(mocks.preloadStream.mock.calls[2]?.[0]).toMatchObject({ path: "/dbz/02.mkv" })
    })

    it("resuelve mediaId=28 -> 12697 ANTES de consultar anime-entry/continuity/skip-times y repara el store", async () => {
        mocks.libraryCollection = {
            lists: [
                {
                    type: "CURRENT",
                    status: "CURRENT",
                    entries: [
                        {
                            mediaId: 12697,
                            media: { id: 28, tmdbId: 12697, idMal: 225, format: "TV" },
                        },
                    ],
                },
            ],
        } as unknown as Anime_LibraryCollection
        mocks.continuityData[12697] = {
            data: { item: { mediaId: 12697, episodeNumber: 34, currentTime: 512, duration: 1479 }, found: true },
            isPending: false,
        }
        mocks.entriesById["12697"] = {
            mediaId: 12697,
            media: { id: 28, tmdbId: 12697, idMal: 225, format: "TV", bannerImage: "/gt-banner.jpg" },
            episodes: [
                { episodeNumber: 34, absoluteEpisodeNumber: 34, titleSpanish: "La sorpresa de Goku", watched: false },
                { episodeNumber: 35, absoluteEpisodeNumber: 35, titleSpanish: "El poder supremo", watched: false },
            ],
            localFiles: [
                { path: "/dbgt/34.mkv", metadata: { episode: 34 } },
                { path: "/dbgt/35.mkv", metadata: { episode: 35 } },
            ],
        }

        const staleEp34: PlaylistItem = {
            id: 28,
            title: "Dragon Ball GT",
            subtitle: "Episodio 34",
            playableUrl: "/dbgt/34.mkv",
            mediaId: 28,
            episodeNumber: 34,
            malId: null,
        }
        const staleEp35: PlaylistItem = {
            id: 28,
            title: "Dragon Ball GT",
            subtitle: "Episodio 35",
            playableUrl: "/dbgt/35.mkv",
            mediaId: 28,
            episodeNumber: 35,
            malId: null,
        }

        useQueueStore.setState({
            playlistQueue: [staleEp34, staleEp35],
            currentQueueIndex: 0,
            activeQueuePlayItem: staleEp34,
        })

        const { invalidateSpy } = renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())

        // Nunca debe haber consultado la PK interna 28 en anime-entry ni continuity
        expect(mocks.getAnimeEntryCalls).not.toContain("28")
        expect(mocks.getAnimeEntryCalls).toContain("12697")
        expect(mocks.continuityCalls).not.toContain(28)
        expect(mocks.continuityCalls).toContain(12697)

        const latest = mocks.playerPropsHistory.at(-1)
        expect(latest).toMatchObject({
            mediaId: 12697,
            malId: 225,
            mediaFormat: "TV",
            episodeNumber: 34,
            initialProgressSeconds: 512,
            nextMediaId: 12697,
            nextMalId: 225,
            nextMediaFormat: "TV",
        })
        expect(latest?.episodes).toHaveLength(2)

        // El store también queda reparado para futuras sesiones
        await waitFor(() => {
            expect(useQueueStore.getState().activeQueuePlayItem?.mediaId).toBe(12697)
        })
        expect(useQueueStore.getState().playlistQueue[0]).toMatchObject({ id: 12697, mediaId: 12697, malId: 225 })
        expect(useQueueStore.getState().playlistQueue[1]).toMatchObject({ id: 12697, mediaId: 12697, malId: 225 })

        act(() => {
            mocks.playerPropsHistory.at(-1)?.onClose()
        })
        expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: continuityQueryKeys.item(12697) })
        expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: continuityQueryKeys.item(28) })
    })

    it("no remapea mediaId=28 en ActiveQueuePlayer cuando 28 es un mediaId público válido en la colección", async () => {
        mocks.libraryCollection = {
            lists: [
                {
                    type: "CURRENT",
                    status: "CURRENT",
                    entries: [
                        { mediaId: 12697, media: { id: 28, idMal: 225, format: "TV" } },
                        { mediaId: 28, media: { id: 99, idMal: 500, format: "MOVIE" } },
                    ],
                },
            ],
        } as unknown as Anime_LibraryCollection

        const validPublic28: PlaylistItem = {
            id: 28,
            title: "Película con mediaId público 28",
            subtitle: "Película",
            playableUrl: "/movies/28.mkv",
            mediaId: 28,
            episodeNumber: 1,
            malId: 500,
            mediaFormat: "MOVIE",
        }
        useQueueStore.setState({
            playlistQueue: [validPublic28],
            currentQueueIndex: 0,
            activeQueuePlayItem: validPublic28,
        })

        renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())

        expect(mocks.getAnimeEntryCalls).toContain("28")
        expect(mocks.getAnimeEntryCalls).not.toContain("12697")
        expect(mocks.continuityCalls).toContain(28)
        expect(mocks.continuityCalls).not.toContain(12697)
        expect(mocks.playerPropsHistory.at(-1)).toMatchObject({
            mediaId: 28,
            malId: 500,
        })
    })

    it("en caché fría (GetLibraryCollection cargando) bloquea llamadas con mediaId=28 y resuelve a 12697 al terminar", async () => {
        mocks.libraryCollection = undefined
        mocks.libraryCollectionLoading = true
        mocks.continuityData[12697] = {
            data: { item: { mediaId: 12697, episodeNumber: 34, currentTime: 512, duration: 1479 }, found: true },
            isPending: false,
        }
        mocks.entriesById["12697"] = {
            mediaId: 12697,
            media: { id: 28, tmdbId: 12697, idMal: 225, format: "TV", bannerImage: "/gt-banner.jpg" },
            episodes: [
                { episodeNumber: 34, absoluteEpisodeNumber: 34, titleSpanish: "La sorpresa de Goku", watched: false },
                { episodeNumber: 35, absoluteEpisodeNumber: 35, titleSpanish: "El poder supremo", watched: false },
            ],
            localFiles: [
                { path: "/dbgt/34.mkv", metadata: { episode: 34 } },
                { path: "/dbgt/35.mkv", metadata: { episode: 35 } },
            ],
        }

        const staleEp34: PlaylistItem = {
            id: 28,
            title: "Dragon Ball GT",
            subtitle: "Episodio 34",
            playableUrl: "/dbgt/34.mkv",
            mediaId: 28,
            episodeNumber: 34,
            malId: null,
        }
        const staleEp35: PlaylistItem = {
            id: 28,
            title: "Dragon Ball GT",
            subtitle: "Episodio 35",
            playableUrl: "/dbgt/35.mkv",
            mediaId: 28,
            episodeNumber: 35,
            malId: null,
        }
        useQueueStore.setState({
            playlistQueue: [staleEp34, staleEp35],
            currentQueueIndex: 0,
            activeQueuePlayItem: staleEp34,
        })

        const view = renderOverlay()
        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)).toBeDefined())

        // Mientras GetLibraryCollection está cargando: cero llamadas con 28 y progreso en espera
        expect(mocks.getAnimeEntryCalls).not.toContain("28")
        expect(mocks.continuityCalls).not.toContain(28)
        expect(mocks.playerPropsHistory.at(-1)).toMatchObject({
            mediaId: undefined,
            malId: null,
            nextMediaId: undefined,
            nextMalId: undefined,
            isInitialProgressPending: true,
            initialProgressSeconds: undefined,
        })

        // Resuelve la colección con 28 -> 12697 (notificando al hook como TanStack Query real)
        act(() => {
            setMockLibraryCollection(
                {
                    lists: [
                        {
                            type: "CURRENT",
                            status: "CURRENT",
                            entries: [
                                {
                                    mediaId: 12697,
                                    media: { id: 28, tmdbId: 12697, idMal: 225, format: "TV" },
                                },
                            ],
                        },
                    ],
                } as unknown as Anime_LibraryCollection,
                false,
            )
        })

        await waitFor(() => expect(mocks.playerPropsHistory.at(-1)?.mediaId).toBe(12697))
        expect(mocks.getAnimeEntryCalls).not.toContain("28")
        expect(mocks.getAnimeEntryCalls).toContain("12697")
        expect(mocks.continuityCalls).not.toContain(28)
        expect(mocks.continuityCalls).toContain(12697)
        expect(mocks.playerPropsHistory.at(-1)).toMatchObject({
            mediaId: 12697,
            malId: 225,
            mediaFormat: "TV",
            nextMediaId: 12697,
            nextMalId: 225,
            initialProgressSeconds: 512,
            isInitialProgressPending: false,
        })
        await waitFor(() => {
            expect(useQueueStore.getState().activeQueuePlayItem?.mediaId).toBe(12697)
        })
        view.unmount()
    })
})
