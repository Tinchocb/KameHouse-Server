import { fireEvent, render, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const fetchAnimeEntry = vi.hoisted(() => vi.fn())
const addToQueue = vi.hoisted(() => vi.fn())

vi.mock("@/api/hooks/anime_entries.hooks", () => ({ fetchAnimeEntry }))
vi.mock("@/hooks/use-prefetch-anime-entry", () => ({ usePrefetchAnimeEntry: () => () => {} }))
vi.mock("@/hooks/use-sound", () => ({ useSound: () => ({ playSound: () => {} }) }))
vi.mock("@/lib/theme/theme-hooks", () => ({ useHideAudienceScore: () => false }))
vi.mock("@/lib/store", () => ({ useQueueStore: { getState: () => ({ addToQueue }) } }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), info: vi.fn(), error: vi.fn() } }))
vi.mock("@/components/shared/deferred-image", () => ({ DeferredImage: () => null }))

import { MovieCard } from "./-MovieCard"
import { buildMoviePlaylistItem, isSameQueueItem } from "@/lib/stores/queue-store"

const entry = {
    mediaId: 7,
    media: {
        id: 7,
        idMal: 987,
        titleSpanish: "Dragon Ball Z: Bardock",
        posterImage: "https://image.tmdb.org/t/p/w780/bardock.jpg",
        bannerImage: "https://image.tmdb.org/t/p/w780/bardock-bg.jpg",
        format: "MOVIE",
        year: 1990,
    },
    libraryData: { mainFileCount: 1 },
} as never

describe("MovieCard (teclado)", () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it("deja una sola parada de Tab y añade a Mi Lista con Q", async () => {
        fetchAnimeEntry.mockResolvedValue({
            localFiles: [
                { path: "" },
                { path: "gdrive://xyz/bardock-13.mkv", parsedInfo: { episode: "13" } },
            ],
        })
        const onClick = vi.fn()
        const { container } = render(<MovieCard entry={entry} era="all" initial={false} onClick={onClick} onHoverCard={() => {}} />)
        const tabbable = Array.from(container.querySelectorAll("button")).filter(b => b.tabIndex >= 0)
        expect(tabbable).toHaveLength(1)

        const first = tabbable[0]
        expect(first).toBeDefined()
        if (first) fireEvent.keyDown(first, { key: "q" })
        expect(fetchAnimeEntry).toHaveBeenCalledWith("7")

        await waitFor(() => expect(addToQueue).toHaveBeenCalledTimes(1))
        expect(addToQueue).toHaveBeenCalledWith(
            {
                id: 7,
                title: "Bardock",
                subtitle: "Película",
                playableUrl: "gdrive://xyz/bardock-13.mkv",
                thumbnail: "https://image.tmdb.org/t/p/w342/bardock.jpg",
                fallbackThumbnail: "https://image.tmdb.org/t/p/w342/bardock-bg.jpg",
                mediaId: 7,
                episodeNumber: 1,
                malId: 987,
                mediaFormat: "MOVIE",
            },
            { openSidebar: false },
        )

        const queuedItem = addToQueue.mock.calls[0]?.[0]
        const fromDetail = buildMoviePlaylistItem({
            mediaId: 7,
            title: "Dragon Ball Z: Bardock",
            playableUrl: "gdrive://xyz/bardock-13.mkv",
            mediaFormat: "MOVIE",
            malId: 987,
            localFile: { parsedInfo: { episode: "13" } },
        })
        expect(isSameQueueItem(queuedItem, fromDetail)).toBe(true)
    })
})
