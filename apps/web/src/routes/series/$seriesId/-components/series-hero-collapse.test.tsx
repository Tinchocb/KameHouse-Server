import { fireEvent, render, screen, act, cleanup } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as React from "react"
import { useUIStore } from "@/lib/store"
import { useNavCompact } from "@/components/ui/app-layout/use-nav-compact"
import { SeriesHeroCollapse } from "./series-hero-collapse"

function mockViewportWidth(width: number) {
    vi.stubGlobal("matchMedia", (query: string): MediaQueryList => {
        const match = /\(min-width:\s*(\d+)px\)/.exec(query)
        const matches = match ? width >= Number(match[1]) : false
        return {
            matches,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }
    })
}

describe("SeriesHeroCollapse", () => {
    beforeEach(() => {
        useUIStore.getState().setNavDensity("auto")
        delete document.documentElement.dataset.uiStyle
        vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
            return setTimeout(() => cb(Date.now()), 0) as unknown as number
        })
        vi.stubGlobal("cancelAnimationFrame", (id: number) => {
            clearTimeout(id)
        })
    })

    afterEach(() => {
        cleanup()
        useUIStore.getState().setNavDensity("auto")
        vi.unstubAllGlobals()
    })

    it("renderiza el contenido hijo en flujo normal", () => {
        render(
            <SeriesHeroCollapse
                title="Dragon Ball Z"
                subtitle="Episodio 1 · 20 min"
                playLabel="Reproducir"
            >
                <div data-testid="hero-content">Hero Principal</div>
            </SeriesHeroCollapse>
        )

        expect(screen.getByTestId("hero-content")).toBeInTheDocument()
        expect(screen.getByText("Hero Principal")).toBeInTheDocument()
    })

    it("la píldora compacta refleja el episodio, título, subtítulo y dispara onPlay", () => {
        const onPlay = vi.fn()
        render(
            <SeriesHeroCollapse
                title="Aparece un misterioso guerrero"
                subtitle="Episodio 1 · 18 min restantes"
                episodeNumber={1}
                resumePercent={45}
                playLabel="Continuar episodio 1"
                onPlay={onPlay}
            >
                <div>Hero</div>
            </SeriesHeroCollapse>
        )

        expect(screen.getByText("1")).toBeInTheDocument()
        expect(screen.getByText("Aparece un misterioso guerrero")).toBeInTheDocument()
        expect(screen.getByText("Episodio 1 · 18 min restantes")).toBeInTheDocument()

        const playBtn = screen.getByRole("button", { name: "Continuar episodio 1", hidden: true })
        fireEvent.click(playBtn)
        expect(onPlay).toHaveBeenCalledTimes(1)
    })

    it("reacciona al scroll del contenedor activando la visibilidad", async () => {
        function ScrollHarness() {
            const containerRef = React.useRef<HTMLDivElement>(null)
            return (
                <div
                    ref={containerRef}
                    data-testid="scroll-container"
                    style={{ height: 400, overflowY: "auto" }}
                >
                    <SeriesHeroCollapse
                        scrollContainerRef={containerRef}
                        title="Dragon Ball"
                        subtitle="Episodio 5"
                        playLabel="Reproducir"
                    >
                        <div style={{ height: 800 }}>Contenido Alto</div>
                    </SeriesHeroCollapse>
                </div>
            )
        }

        render(<ScrollHarness />)

        const container = screen.getByTestId("scroll-container")
        const region = screen.getByRole("region", { hidden: true })

        // Inicialmente oculto
        expect(region).toHaveAttribute("aria-hidden", "true")

        // Simulamos scroll más allá del umbral (MIN_SCROLL_TRIGGER = 220)
        await act(async () => {
            Object.defineProperty(container, "scrollTop", { value: 350, writable: true })
            fireEvent.scroll(container)
            await new Promise((r) => setTimeout(r, 10))
        })

        // Tras scroll, se vuelve visible
        expect(region).toHaveAttribute("aria-hidden", "false")
    })

    it("en 1280px con marca expandida baja debajo de KAMEHOUSE para no taparlo", () => {
        mockViewportWidth(1280)
        useUIStore.getState().setNavDensity("expanded")

        render(
            <SeriesHeroCollapse
                title="Dragon Ball Z"
                subtitle="Episodio 4 · 23 min restantes"
                playLabel="Reproducir"
            >
                <div>Hero</div>
            </SeriesHeroCollapse>
        )

        const region = screen.getByRole("region", { hidden: true })
        expect(region).toHaveClass("top-[4.25rem]", "left-8")
        expect(region).not.toHaveClass("left-[6rem]")
    })

    it("en 1500px con marca expandida se ubica junto a KAMEHOUSE sin solaparlo", () => {
        mockViewportWidth(1500)
        useUIStore.getState().setNavDensity("expanded")

        render(
            <SeriesHeroCollapse
                title="Dragon Ball Z"
                subtitle="Episodio 4 · 23 min restantes"
                playLabel="Reproducir"
            >
                <div>Hero</div>
            </SeriesHeroCollapse>
        )

        const region = screen.getByRole("region", { hidden: true })
        expect(region).toHaveClass("top-3.5", "left-[13.25rem]")
    })

    it("con barra compacta se ancla junto al logo compacto", () => {
        mockViewportWidth(1280)
        useUIStore.getState().setNavDensity("compact")

        render(
            <SeriesHeroCollapse
                title="Dragon Ball Z"
                subtitle="Episodio 4 · 23 min restantes"
                playLabel="Reproducir"
            >
                <div>Hero</div>
            </SeriesHeroCollapse>
        )

        const region = screen.getByRole("region", { hidden: true })
        expect(region).toHaveClass("top-3.5", "left-[6rem]")
    })

    it("se reubica al instante cuando el puntero expande la barra desde otro consumidor", () => {
        mockViewportWidth(1280)
        useUIStore.getState().setNavDensity("auto")

        let latestHandlers: ReturnType<typeof useNavCompact>["handlers"] | null = null
        function NavConsumer() {
            const { handlers } = useNavCompact()
            latestHandlers = handlers
            return null
        }

        const scroller = document.createElement("div")
        scroller.setAttribute("data-scroll-container", "true")
        let scrollTop = 0
        Object.defineProperty(scroller, "scrollTop", { get: () => scrollTop, configurable: true })
        document.body.appendChild(scroller)

        try {
            vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
            render(
                <>
                    <NavConsumer />
                    <SeriesHeroCollapse
                        title="Dragon Ball Z"
                        subtitle="Episodio 4 · 23 min restantes"
                        playLabel="Reproducir"
                    >
                        <div>Hero</div>
                    </SeriesHeroCollapse>
                </>
            )

            const region = screen.getByRole("region", { hidden: true })

            act(() => {
                scrollTop = 60
                scroller.dispatchEvent(new Event("scroll"))
                vi.advanceTimersByTime(10)
                scrollTop = 140
                scroller.dispatchEvent(new Event("scroll"))
                vi.advanceTimersByTime(10)
            })
            expect(region).toHaveClass("top-3.5", "left-[6rem]")

            act(() => {
                latestHandlers!.onPointerEnter({ pointerType: "mouse" } as never)
            })
            expect(region).toHaveClass("top-[4.25rem]", "left-8")
        } finally {
            vi.useRealTimers()
            scroller.remove()
        }
    })
})
