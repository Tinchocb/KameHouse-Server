import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { LazyMotion, domAnimation } from "framer-motion"
import { createMemoryHistory, createRootRoute, createRouter, RouterContextProvider } from "@tanstack/react-router"
import type { ComponentProps } from "react"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { PlayerBottomBar } from "./player-bottombar"

// La línea de tiempo tiene su propia lógica: aquí solo interesan los botones de la barra.
vi.mock("./seek-bar", () => ({ SeekBar: () => null }))

type BarProps = ComponentProps<typeof PlayerBottomBar>

function mockViewport(isDesktop: boolean) {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
        matches: query.includes("min-width") ? isDesktop : false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
    }))
}

function makeProps(overrides: Partial<BarProps> = {}): BarProps {
    const base = {
        duration: 1420,
        // Las refs solo se reenvían a la línea de tiempo (mockeada): basta con un objeto.
        progressBarRef: { current: null },
        thumbRef: { current: null },
        progressInputRef: { current: null },
        timeTextRef: { current: null },
        handleSeek: vi.fn(),
        isPlaying: false,
        togglePlay: vi.fn(),
        isMuted: false,
        toggleMute: vi.fn(),
        volume: 1,
        handleVolume: vi.fn(),
        audioTracks: [],
        activeAudioIndex: 0,
        onSelectAudio: vi.fn(),
        subtitleTracks: [],
        activeSubtitleIndex: null,
        onSelectSubtitle: vi.fn(),
        isJassubLoading: false,
        episodeSources: [],
        activeStreamUrl: "",
        handleSourceSwitch: vi.fn(),
        isFullscreen: false,
        toggleFullscreen: vi.fn(),
        settingsOpen: false,
        onToggleSettings: vi.fn(),
        marathonMode: false,
        onMarathonModeChange: vi.fn(),
        onNextEpisode: vi.fn(),
        hasNextEpisode: true,
        onToggleEpisodesSidebar: vi.fn(),
        hasEpisodes: true,
        onToggleQueueSidebar: vi.fn(),
        hasQueue: true,
        onOpenInMpv: vi.fn(),
    }
    return { ...base, ...overrides } as unknown as BarProps
}

function renderBar(overrides: Partial<BarProps> = {}) {
    const props = makeProps(overrides)
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    queryClient.setQueryData([API_ENDPOINTS.SETTINGS.GetSettings.key], { theme: { themeEnableBlurringEffects: true } })
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ["/"] }) })
    render(
        <QueryClientProvider client={queryClient}>
            <RouterContextProvider router={router}>
                <LazyMotion features={domAnimation}>
                    <PlayerBottomBar {...props} />
                </LazyMotion>
            </RouterContextProvider>
        </QueryClientProvider>
    )
    return props
}

describe("PlayerBottomBar · controles visibles", () => {
    beforeEach(() => {
        mockViewport(true)
    })

    afterEach(() => {
        delete document.documentElement.dataset.uiStyle
    })

    it("tema por defecto: la barra conserva reproducción, volumen, maratón, siguiente, ajustes y pantalla completa", () => {
        renderBar()
        expect(screen.getByRole("button", { name: /Reproducir|Pausar/ })).toBeInTheDocument()
        expect(screen.getByRole("group", { name: "Control de volumen" })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: /modo Maratón/ })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: "Siguiente episodio [N]" })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: "Configuración [O]" })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: "Pantalla completa [F]" })).toBeInTheDocument()
    })

    it("tema por defecto: ±10 s, Episodios y Mi lista salen de la barra", () => {
        renderBar()
        expect(screen.queryByRole("button", { name: /Retroceder 10s/ })).toBeNull()
        expect(screen.queryByRole("button", { name: /Avanzar 10s/ })).toBeNull()
        expect(screen.queryByRole("button", { name: "Episodios [E]" })).toBeNull()
        expect(screen.queryByRole("button", { name: "Mi Lista [Q]" })).toBeNull()
    })

    it("tema por defecto: el menú de ajustes reúne Episodios, Mi lista y mpv, sin saltos de ±10 s", () => {
        renderBar({ settingsOpen: true })
        expect(screen.queryByRole("button", { name: /Retroceder 10 s/ })).toBeNull()
        expect(screen.queryByRole("button", { name: /Avanzar 10 s/ })).toBeNull()
        expect(screen.getByRole("button", { name: /Episodios/ })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: /Mi lista/ })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: /Abrir en mpv/ })).toBeInTheDocument()
    })

    it("tema por defecto: Abrir en mpv desde el menú llama al handoff", () => {
        const props = renderBar({ settingsOpen: true })
        fireEvent.click(screen.getByRole("button", { name: /Abrir en mpv/ }))
        expect(props.onOpenInMpv).toHaveBeenCalledOnce()
    })

    it("tema Minimalista: quita volumen y siguiente episodio; conserva reproducción, maratón, más opciones y pantalla completa", () => {
        document.documentElement.dataset.uiStyle = "classic-minimalist"
        renderBar()
        expect(screen.getByRole("button", { name: /Reproducir|Pausar/ })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: /modo Maratón/ })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: "Más opciones [O]" })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: "Pantalla completa [F]" })).toBeInTheDocument()
        expect(screen.queryByRole("group", { name: "Control de volumen" })).toBeNull()
        expect(screen.queryByRole("button", { name: "Siguiente episodio [N]" })).toBeNull()
    })

    it("tema Minimalista: el menú ofrece Episodios, Mi lista y mpv, sin saltos de ±10 s", () => {
        document.documentElement.dataset.uiStyle = "classic-minimalist"
        renderBar({ settingsOpen: true })
        expect(screen.queryByRole("button", { name: /Retroceder 10 s/ })).toBeNull()
        expect(screen.queryByRole("button", { name: /Avanzar 10 s/ })).toBeNull()
        expect(screen.getByRole("button", { name: /Episodios/ })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: /Mi lista/ })).toBeInTheDocument()
        expect(screen.getByRole("button", { name: /Abrir en mpv/ })).toBeInTheDocument()
    })

    it("desactiva pointer-events-auto cuando controlsVisible es false", () => {
        const props = makeProps({ controlsVisible: false })
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
        queryClient.setQueryData([API_ENDPOINTS.SETTINGS.GetSettings.key], { theme: { themeEnableBlurringEffects: true } })
        const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ["/"] }) })
        const { container } = render(
            <QueryClientProvider client={queryClient}>
                <RouterContextProvider router={router}>
                    <LazyMotion features={domAnimation}>
                        <PlayerBottomBar {...props} />
                    </LazyMotion>
                </RouterContextProvider>
            </QueryClientProvider>
        )
        const bar = container.firstElementChild as HTMLElement
        expect(bar).toHaveClass("pointer-events-none")
        expect(bar).not.toHaveClass("pointer-events-auto")
    })

    it("suelta el foco al hacer clic con el mouse y lo conserva con teclado", () => {
        renderBar()
        const playBtn = screen.getByRole("button", { name: "Reproducir [Espacio]" })
        playBtn.focus()
        expect(playBtn).toHaveFocus()

        fireEvent.click(playBtn, { detail: 0 })
        expect(playBtn).toHaveFocus()

        fireEvent.click(playBtn, { detail: 1 })
        expect(playBtn).not.toHaveFocus()
    })

    it.each(["MOVIE", "OVA", "SPECIAL"])("oculta el botón de modo Maratón en películas (%s)", (mediaFormat) => {
        renderBar({ mediaFormat, marathonMode: true })
        expect(screen.queryByRole("button", { name: /modo Maratón/ })).toBeNull()
    })

    it("muestra Episodio anterior [P] solo cuando hay episodio previo disponible en tema por defecto", () => {
        const onPreviousEpisode = vi.fn()
        renderBar({ hasPreviousEpisode: true, onPreviousEpisode })
        const prevBtn = screen.getByRole("button", { name: "Episodio anterior [P]" })
        fireEvent.click(prevBtn)
        expect(onPreviousEpisode).toHaveBeenCalledOnce()

        document.documentElement.dataset.uiStyle = "classic-minimalist"
        renderBar({ hasPreviousEpisode: true, onPreviousEpisode })
        expect(screen.queryAllByRole("button", { name: "Episodio anterior [P]" })).toHaveLength(1)
    })
})
