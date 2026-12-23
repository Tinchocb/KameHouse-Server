import { render, screen, fireEvent } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { LazyMotion, domAnimation } from "framer-motion"
import type { PremiumEpisode } from "@/api/types/series.types"
import { useQueueStore } from "@/lib/stores/queue-store"
import { PremiumEpisodeList } from "./premium-episode-list"

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/lib/theme/theme-hooks", () => ({ useThemeSettings: () => ({}) }))
vi.mock("../-hooks/use-saga-episodes-ready", () => ({
    useSagaEpisodesReady: (episodes: PremiumEpisode[]) => ({ episodes, pending: false }),
}))
vi.mock("@tanstack/react-virtual", () => ({
    useVirtualizer: (options: { count: number }) => ({
        options: { scrollMargin: 0 },
        getTotalSize: () => 180,
        getVirtualItems: () => Array.from({ length: options.count }, (_, index) => ({ index, start: index * 180 })),
        measureElement: () => {},
        scrollToIndex: () => {},
    }),
}))

const mockEpisodes: PremiumEpisode[] = [
    {
        id: "1",
        number: 1,
        title: "Aparece un mini Goku",
        description: "Goku entrena en la montaña",
        thumbnailUrl: "/thumb1.jpg",
        episodeType: "Canon",
        isWatched: true,
        localFilePath: "/path/ep1.mkv",
    },
    {
        id: "2",
        number: 2,
        title: "El secreto de las esferas",
        description: "Bulma y Goku buscan esferas",
        thumbnailUrl: "/thumb2.jpg",
        episodeType: "Filler",
        isWatched: false,
        localFilePath: "/path/ep2.mkv",
    },
]

describe("PremiumEpisodeList - Buscador y posición", () => {
    it("renderiza el buscador con label accesible y placeholder correcto", () => {
        render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList episodes={mockEpisodes} />
            </LazyMotion>
        )

        const input = screen.getByRole("textbox", { name: "Buscar episodio" })
        expect(input).toBeInTheDocument()
        expect(input).toHaveClass("glass-frosted-pill")
        expect(input).toHaveClass("h-11")
    })

    it("filtra episodios al escribir en el buscador y muestra el contador", () => {
        render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList episodes={mockEpisodes} />
            </LazyMotion>
        )

        const input = screen.getByRole("textbox", { name: "Buscar episodio" })
        fireEvent.change(input, { target: { value: "mini Goku" } })

        expect(screen.getByText(/de 2 episodios/)).toBeInTheDocument()
        expect(screen.getByText(/Aparece un mini Goku/)).toBeInTheDocument()
        expect(screen.queryByText(/El secreto de las esferas/)).not.toBeInTheDocument()
    })

    it("permite limpiar la búsqueda con el botón dedicado", () => {
        render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList episodes={mockEpisodes} />
            </LazyMotion>
        )

        const input = screen.getByRole("textbox", { name: "Buscar episodio" })
        fireEvent.change(input, { target: { value: "mini Goku" } })

        const clearBtn = screen.getByRole("button", { name: "Limpiar búsqueda" })
        expect(clearBtn).toBeInTheDocument()

        fireEvent.click(clearBtn)
        expect(input).toHaveValue("")
        expect(screen.getByText(/Aparece un mini Goku/)).toBeInTheDocument()
        expect(screen.getByText(/El secreto de las esferas/)).toBeInTheDocument()
    })

    it("enfoca el buscador al presionar '/' en el teclado", () => {
        render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList episodes={mockEpisodes} />
            </LazyMotion>
        )

        const input = screen.getByRole("textbox", { name: "Buscar episodio" })
        expect(document.activeElement).not.toBe(input)

        fireEvent.keyDown(window, { key: "/" })
        expect(document.activeElement).toBe(input)
    })

    it("muestra estado vacío contextual y permite limpiar si no hay coincidencias", () => {
        render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList episodes={mockEpisodes} />
            </LazyMotion>
        )

        const input = screen.getByRole("textbox", { name: "Buscar episodio" })
        fireEvent.change(input, { target: { value: "episodio inexistente" } })

        expect(screen.getByText("No se encontraron episodios")).toBeInTheDocument()
        expect(screen.getByText(/No hay coincidencias para "episodio inexistente"/)).toBeInTheDocument()

        const clearButtons = screen.getAllByRole("button", { name: "Limpiar búsqueda" })
        expect(clearButtons.length).toBeGreaterThan(0)
        fireEvent.click(clearButtons[0])
        expect(input).toHaveValue("")
    })
})

function createMockScrollContainer(scrollTop: number, listOffsetTop: number) {
    const scroller = document.createElement("div")
    scroller.setAttribute("data-scroll-container", "true")
    Object.defineProperty(scroller, "scrollTop", { value: scrollTop, writable: true, configurable: true })
    const scrollTo = vi.fn(({ top }: ScrollToOptions) => {
        if (typeof top === "number") scroller.scrollTop = top
    })
    scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo
    scroller.getBoundingClientRect = () =>
        ({ top: 0, bottom: 800, left: 0, right: 1280, width: 1280, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

    const anchor = document.createElement("div")
    anchor.getBoundingClientRect = () =>
        ({
            top: listOffsetTop - scroller.scrollTop,
            bottom: listOffsetTop - scroller.scrollTop + 2000,
            left: 0,
            right: 900,
            width: 900,
            height: 2000,
            x: 0,
            y: listOffsetTop - scroller.scrollTop,
            toJSON: () => ({}),
        }) as DOMRect

    return { scroller, anchor, scrollTo }
}

describe("PremiumEpisodeList - Scroll al cambiar de saga", () => {
    it("sube al primer episodio cuando está scrolleado abajo y cambia de saga", () => {
        const { scroller, anchor, scrollTo } = createMockScrollContainer(2400, 900)
        const anchorRef = { current: anchor }

        const { rerender } = render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId="saiyajin"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        expect(scrollTo).not.toHaveBeenCalled()

        rerender(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId="freezer"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        expect(scrollTo).toHaveBeenCalledTimes(1)
        expect(scrollTo).toHaveBeenCalledWith({ top: 900 - 88, behavior: "smooth" })
    })

    it("no scrollea hacia abajo si el usuario todavía está arriba del primer episodio", () => {
        const { scroller, anchor, scrollTo } = createMockScrollContainer(120, 900)
        const anchorRef = { current: anchor }

        const { rerender } = render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId="saiyajin"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        rerender(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId="freezer"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        expect(scrollTo).not.toHaveBeenCalled()
    })

    it("no scrollea durante la resolución inicial de la saga por defecto", () => {
        const { scroller, anchor, scrollTo } = createMockScrollContainer(2400, 900)
        const anchorRef = { current: anchor }

        const { rerender } = render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId={undefined}
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        rerender(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId="saiyajin"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        expect(scrollTo).not.toHaveBeenCalled()
    })

    it("no pisa el scroll del sub-arco si se selecciona saga y sub-arco a la vez", () => {
        const { scroller, anchor, scrollTo } = createMockScrollContainer(2400, 900)
        const anchorRef = { current: anchor }

        const { rerender } = render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId="saiyajin"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        rerender(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={mockEpisodes}
                    activeSagaId="freezer"
                    activeSubSagaStart={2}
                    activeSubSagaEnd={2}
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        expect(scrollTo).not.toHaveBeenCalled()
    })
})

describe("PremiumEpisodeList - Añadir a la cola", () => {
    it("usa seriesMediaId como mediaId y nunca emite el número/id del episodio si falta seriesMediaId", () => {
        useQueueStore.setState({ playlistQueue: [], currentQueueIndex: -1, activeQueuePlayItem: null })

        const { unmount } = render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList episodes={mockEpisodes} seriesMediaId={12697} />
            </LazyMotion>,
        )
        fireEvent.click(screen.getAllByRole("button", { name: "Añadir a la cola" })[0])
        expect(useQueueStore.getState().playlistQueue[0]).toMatchObject({
            id: 12697,
            mediaId: 12697,
            episodeNumber: 1,
        })
        unmount()

        useQueueStore.setState({ playlistQueue: [], currentQueueIndex: -1, activeQueuePlayItem: null })
        render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList episodes={mockEpisodes} />
            </LazyMotion>,
        )
        fireEvent.click(screen.getAllByRole("button", { name: "Añadir a la cola" })[1])
        expect(useQueueStore.getState().playlistQueue[0]).toMatchObject({
            id: "/path/ep2.mkv",
            mediaId: 0,
            episodeNumber: 2,
        })
    })
})
