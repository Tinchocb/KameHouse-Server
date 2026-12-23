import { fireEvent, render, screen } from "@testing-library/react"
import { LazyMotion, domAnimation } from "framer-motion"
import { describe, expect, it, vi } from "vitest"
import type { PremiumEpisode } from "@/api/types/series.types"
import { PremiumEpisodeList } from "./premium-episode-list"

const loading = vi.hoisted(() => ({ pending: true }))
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }))
vi.mock("@/lib/theme/theme-hooks", () => ({ useThemeSettings: () => ({}) }))
vi.mock("../-hooks/use-saga-episodes-ready", () => ({
    useSagaEpisodesReady: (episodes: PremiumEpisode[]) => ({ episodes, pending: loading.pending }),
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

describe("episodios retenidos al cambiar de saga", () => {
    it("impide reproducir la lista anterior y vuelve a habilitarla cuando está lista", () => {
        loading.pending = true
        const onPlay = vi.fn()
        const episodes: PremiumEpisode[] = [{
            id: "1", number: 1, title: "Prueba", description: "", thumbnailUrl: "",
            episodeType: "Canon", isWatched: false,
        }]
        const view = () => <LazyMotion features={domAnimation}>
            <PremiumEpisodeList episodes={episodes} onPlay={onPlay} activeSagaId={loading.pending ? "waiting" : "ready"} />
        </LazyMotion>
        const { rerender } = render(view())
        const play = screen.getByRole("button", { name: /Reproducir episodio 1/ })
        expect(play.closest("[inert]")).not.toBeNull()
        fireEvent.click(play) // Incluso una activación programática no debe ejecutar el callback viejo.
        expect(onPlay).not.toHaveBeenCalled()
        loading.pending = false
        rerender(view())
        expect(play.closest("[inert]")).toBeNull()
        fireEvent.click(play)
        expect(onPlay).toHaveBeenCalledWith(1)
    })

    it("completa la subida al primer episodio si el cambio de alto interrumpió el scroll mientras precargaba", () => {
        loading.pending = false
        const scroller = document.createElement("div")
        Object.defineProperty(scroller, "scrollTop", { value: 2600, writable: true, configurable: true })
        const scrollTo = vi.fn()
        scroller.scrollTo = scrollTo as unknown as typeof scroller.scrollTo
        scroller.getBoundingClientRect = () =>
            ({ top: 0, bottom: 800, left: 0, right: 1280, width: 1280, height: 800, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect

        const anchor = document.createElement("div")
        anchor.getBoundingClientRect = () =>
            ({
                top: 900 - scroller.scrollTop,
                bottom: 2900 - scroller.scrollTop,
                left: 0,
                right: 900,
                width: 900,
                height: 2000,
                x: 0,
                y: 900 - scroller.scrollTop,
                toJSON: () => ({}),
            }) as DOMRect
        const anchorRef = { current: anchor }

        const episodes: PremiumEpisode[] = [{
            id: "1", number: 1, title: "Prueba", description: "", thumbnailUrl: "",
            episodeType: "Canon", isWatched: false,
        }]

        const { rerender } = render(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={episodes}
                    activeSagaId="saiyajin"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )

        // Cambio a nueva saga mientras precarga (simulamos que scrollTop aún no llegó al destino)
        loading.pending = true
        rerender(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={episodes}
                    activeSagaId="freezer"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )
        expect(scrollTo).toHaveBeenCalledTimes(1)
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 812, behavior: "smooth" })

        // La nueva saga termina de precargar y el navegador dejó scrollTop interrumpido en 1500
        scroller.scrollTop = 1500
        loading.pending = false
        rerender(
            <LazyMotion features={domAnimation}>
                <PremiumEpisodeList
                    episodes={[...episodes]}
                    activeSagaId="freezer"
                    scrollElement={scroller}
                    scrollTargetRef={anchorRef}
                />
            </LazyMotion>,
        )
        expect(scrollTo).toHaveBeenCalledTimes(2)
        expect(scrollTo).toHaveBeenLastCalledWith({ top: 812, behavior: "smooth" })
    })
})
