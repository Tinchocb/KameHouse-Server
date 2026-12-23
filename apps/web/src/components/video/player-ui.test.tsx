import { describe, it, expect, vi, afterEach } from "vitest"
import { render, screen, fireEvent, act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { LazyMotion, domAnimation } from "framer-motion"
import { createMemoryHistory, createRootRoute, createRouter, RouterContextProvider } from "@tanstack/react-router"
import type { ComponentProps } from "react"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { useQueueStore } from "@/lib/store"
import { PlayerUI } from "./player-ui"
import { SKIP_INTRO_AUTO_HIDE_MS } from "./useSkipButtonAutoHide"
import type { PlayerCore } from "./player-core"

vi.mock("./useVideoContentBounds", () => ({
    useVideoContentBounds: () => null,
}))

vi.mock("./usePlaybackEntrance", () => ({
    usePlaybackEntrance: () => ({ phase: "done", revealDurationMs: 0, showLoadingIndicator: false }),
}))

function createMockCore(stateOverrides: Partial<PlayerCore["state"]> = {}): PlayerCore {
    return {
        domElements: {
            videoElement: { current: null },
            containerElement: { current: null },
            progressBarElement: { current: null },
            thumbElement: { current: null },
            progressInputElement: { current: null },
            timeTextElement: { current: null },
        } as unknown as PlayerCore["domElements"],
        state: {
            isPlaying: true,
            duration: 1420,
            currentTime: 100,
            volume: 1,
            isMuted: false,
            isFullscreen: false,
            controlsVisible: true,
            controlsHideDelayMs: 3000,
            status: "ready",
            isStreamSwitching: false,
            streamSwitchReason: "audio",
            errorMsg: "",
            isBuffering: false,
            isSeeking: false,
            flash: null,
            skipMode: null,
            skipRemainingSeconds: 0,
            segmentProgress: 0,
            showNextEpisode: false,
            hasNextEpisode: false,
            countdownSeconds: 0,
            showCountdown: false,
            remainingProgress: 0,
            audioTracks: [],
            activeAudioIndex: 0,
            subtitleTracks: [],
            activeSubtitleIndex: null,
            isJassubLoading: false,
            isPgsLoading: false,
            isSettingsOpen: false,
            autoSkipIntro: false,
            autoSkipOutro: false,
            playbackRate: 1,
            aspectRatio: "contain",
            subtitleSize: 100,
            loopEnabled: false,
            showStats: false,
            showShortcuts: false,
            statsData: null,
            hlsLevels: [],
            activeHlsLevel: -1,
            previewManager: null,
            autoDisableSubtitlesWhenDubbed: true,
            marathonMode: false,
            showAutoSkipToast: null,
            chapters: [],
            activeChapter: null,
            episodeTransition: {
                phase: "idle",
                kind: null,
                exitDurationMs: 0,
                enterDurationMs: 0,
                showLoadingIndicator: false,
            },
            shouldPrestageNext: false,
            ...stateOverrides,
        },
        actions: {
            setIsPlaying: vi.fn(),
            setDuration: vi.fn(),
            setIsBuffering: vi.fn(),
            setIsSeeking: vi.fn(),
            setControlsVisible: vi.fn(),
            setControlsHideDelayMs: vi.fn(),
            setIsSettingsOpen: vi.fn(),
            triggerControlsVisibility: vi.fn(),
            togglePlay: vi.fn(),
            handleSeek: vi.fn(),
            handleSeekStart: vi.fn(),
            handleSeekEnd: vi.fn(),
            skipTime: vi.fn(),
            handleVolume: vi.fn(),
            toggleMute: vi.fn(),
            onSelectAudio: vi.fn(),
            onSelectSubtitle: vi.fn(),
            toggleFullscreen: vi.fn(),
            handleSkipIntro: vi.fn(),
            undoSkip: vi.fn(),
            handleTimeUpdate: vi.fn(),
            changePlaybackRate: vi.fn(),
            setShowShortcuts: vi.fn(),
            setAutoSkipIntro: vi.fn(),
            setAutoSkipOutro: vi.fn(),
            setHlsLevel: vi.fn(),
            setAspectRatio: vi.fn(),
            setSubtitleSize: vi.fn(),
            setLoopEnabled: vi.fn(),
            setMarathonMode: vi.fn(),
            setAutoDisableSubtitlesWhenDubbed: vi.fn(),
            retryStream: vi.fn(),
            switchSource: vi.fn(),
            flushProgressSync: vi.fn(),
            cancelEpisodeTransition: vi.fn(),
            advanceToNextEpisode: vi.fn(),
        },
    }
}

function renderPlayerUI(
    stateOverrides: Partial<PlayerCore["state"]> = {},
    propOverrides: Partial<ComponentProps<typeof PlayerUI>> = {},
) {
    const core = createMockCore(stateOverrides)
    const props: ComponentProps<typeof PlayerUI> = {
        title: "Dragon Ball Z",
        episodeLabel: "Episodio 1",
        onClose: vi.fn(),
        playableUrl: "http://localhost/video.mp4",
        streamType: "direct",
        episodeSources: [],
        onSourceSwitch: vi.fn(),
        core,
        ...propOverrides,
    }
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
    queryClient.setQueryData([API_ENDPOINTS.SETTINGS.GetSettings.key], { theme: { themeEnableBlurringEffects: true } })
    const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ["/"] }) })
    return render(
        <QueryClientProvider client={queryClient}>
            <RouterContextProvider router={router}>
                <LazyMotion features={domAnimation}>
                    <PlayerUI {...props} />
                </LazyMotion>
            </RouterContextProvider>
        </QueryClientProvider>
    )
}

describe("PlayerUI · sincronización de cursor y menú", () => {
    it("mantiene visibles cursor y barras mientras controlsVisible es true", () => {
        const { container } = renderPlayerUI({ controlsVisible: true, isPlaying: true })
        const region = screen.getByRole("region", { name: "Reproductor de video" })
        const topBar = container.querySelector(".player-top-bar") as HTMLElement
        const bottomBar = container.querySelector(".player-bottom-bar") as HTMLElement

        expect(region).not.toHaveAttribute("data-cursor-hidden")
        expect(region).not.toHaveClass("cursor-none")
        expect(topBar).toHaveClass("opacity-100")
        expect(bottomBar).toHaveClass("opacity-100")
        expect(bottomBar.firstElementChild).toHaveClass("pointer-events-auto")
    })

    it("oculta el cursor sobre todo el reproductor y desactiva pointer-events en barras al ocultar el menú", () => {
        const { container } = renderPlayerUI({ controlsVisible: false, isPlaying: true })
        const region = screen.getByRole("region", { name: "Reproductor de video" })
        const topBar = container.querySelector(".player-top-bar") as HTMLElement
        const bottomBar = container.querySelector(".player-bottom-bar") as HTMLElement

        expect(region).toHaveAttribute("data-cursor-hidden", "true")
        expect(region).toHaveClass("cursor-none")
        expect(topBar).toHaveClass("opacity-0", "pointer-events-none", "cursor-none", "[&_*]:!pointer-events-none", "[&_*]:!cursor-none")
        expect(bottomBar).toHaveClass("opacity-0", "pointer-events-none", "cursor-none", "[&_*]:!pointer-events-none", "[&_*]:!cursor-none")
        expect(bottomBar.firstElementChild).toHaveClass("pointer-events-none")
        expect(bottomBar.firstElementChild).not.toHaveClass("pointer-events-auto")
    })

    it("no oculta el cursor cuando la reproducción está pausada", () => {
        const { container } = renderPlayerUI({ controlsVisible: false, isPlaying: false })
        const region = screen.getByRole("region", { name: "Reproductor de video" })
        const bottomBar = container.querySelector(".player-bottom-bar") as HTMLElement

        expect(region).not.toHaveAttribute("data-cursor-hidden")
        expect(region).not.toHaveClass("cursor-none")
        expect(bottomBar).not.toHaveClass("cursor-none")
    })
})

describe("PlayerUI · selección en cola sin doble reproductor", () => {
    afterEach(() => {
        useQueueStore.setState(useQueueStore.getInitialState(), true)
    })

    it("usa syncQueueIndex + onSelectEpisode para la misma serie y setCurrentQueueIndex para otra serie", () => {
        const onSelectEpisode = vi.fn()
        const setIsQueueSidebarOpen = vi.fn()
        useQueueStore.setState({
            playlistQueue: [
                { id: "ep1", title: "DBZ Ep 1", playableUrl: "/ep1.mkv", mediaId: 10, episodeNumber: 1 },
                { id: "ep2", title: "DBZ Ep 2", playableUrl: "/ep2.mkv", mediaId: 10, episodeNumber: 2 },
                { id: "gt1", title: "DBGT Ep 1", playableUrl: "/gt1.mkv", mediaId: 20, episodeNumber: 1 },
            ],
            currentQueueIndex: 0,
            activeQueuePlayItem: null,
        })

        renderPlayerUI({}, {
            mediaId: 10,
            episodeNumber: 1,
            onSelectEpisode,
            isQueueSidebarOpen: true,
            setIsQueueSidebarOpen,
        })

        fireEvent.click(screen.getByRole("button", { name: "Reproducir DBZ Ep 2" }))
        expect(onSelectEpisode).toHaveBeenCalledWith(2)
        expect(useQueueStore.getState().currentQueueIndex).toBe(1)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()

        fireEvent.click(screen.getByRole("button", { name: "Reproducir DBGT Ep 1" }))
        expect(useQueueStore.getState().currentQueueIndex).toBe(2)
        expect(useQueueStore.getState().activeQueuePlayItem?.mediaId).toBe(20)
        expect(setIsQueueSidebarOpen).toHaveBeenCalledWith(false)
    })
})

describe("PlayerUI · auto-ocultado de Saltar intro y resumen", () => {
    afterEach(() => {
        vi.useRealTimers()
    })

    it("oculta automáticamente Saltar intro y resumen tras 5s sin controles y lo muestra al volver los controles", () => {
        vi.useFakeTimers()
        const { rerender } = renderPlayerUI({
            skipMode: "intro",
            skipIncludesMergedOpRecap: true,
            skipRemainingSeconds: 80,
            controlsVisible: false,
            isPlaying: true,
        })

        const btn = screen.getByRole("button", { name: "Saltar intro y resumen" })
        expect(btn.parentElement).toHaveClass("opacity-100")

        act(() => vi.advanceTimersByTime(SKIP_INTRO_AUTO_HIDE_MS))
        expect(btn.parentElement).toHaveClass("opacity-0")

        const coreWithControls = createMockCore({
            skipMode: "intro",
            skipIncludesMergedOpRecap: true,
            skipRemainingSeconds: 75,
            controlsVisible: true,
            isPlaying: true,
        })
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
        queryClient.setQueryData([API_ENDPOINTS.SETTINGS.GetSettings.key], { theme: { themeEnableBlurringEffects: true } })
        const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory({ initialEntries: ["/"] }) })
        rerender(
            <QueryClientProvider client={queryClient}>
                <RouterContextProvider router={router}>
                    <LazyMotion features={domAnimation}>
                        <PlayerUI
                            title="Dragon Ball Z"
                            episodeLabel="Episodio 1"
                            onClose={vi.fn()}
                            playableUrl="http://localhost/video.mp4"
                            streamType="direct"
                            episodeSources={[]}
                            onSourceSwitch={vi.fn()}
                            core={coreWithControls}
                        />
                    </LazyMotion>
                </RouterContextProvider>
            </QueryClientProvider>
        )

        expect(screen.getByRole("button", { name: "Saltar intro y resumen" }).parentElement).toHaveClass("opacity-100")
    })
})
