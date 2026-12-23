import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { PresenceContext } from "framer-motion"
import { LoadingErrorOverlay, SkipIntroOverlay, CenterPlayFlash, AutoSkipToastOverlay, NextEpisodeOverlay, NextEpisodeLayer, EpisodeTransitionOverlay, PlaybackEntranceOverlay, formatPlaybackEntranceMeta, STREAM_FILE_MISSING_MSG, STREAM_DRIVE_AUTH_MSG } from "./player-overlays"
import type { EpisodeTransitionState } from "./useEpisodeTransition"
import type { PlaybackEntranceState } from "./usePlaybackEntrance"

describe("Player Overlays", () => {
    describe("LoadingErrorOverlay", () => {
        it("renders loading state", () => {
            const { container } = render(<LoadingErrorOverlay status="loading" errorMsg="" isBuffering={false} onClose={() => {}} />)
            expect(container.querySelector("svg.lucide-loader-circle")).toBeInTheDocument()
        })

        it("renders error state with generic message", () => {
            render(<LoadingErrorOverlay status="error" errorMsg="Stream no encontrado" isBuffering={false} onClose={() => {}} />)
            expect(screen.getByText(/No se pudo reproducir/i)).toBeInTheDocument()
            expect(screen.getByText("Stream no encontrado")).toBeInTheDocument()
        })

        it("titula distinto cuando falta el archivo", () => {
            render(<LoadingErrorOverlay status="error" errorMsg={STREAM_FILE_MISSING_MSG} isBuffering={false} onClose={() => {}} />)
            expect(screen.getByText(/ARCHIVO NO DISPONIBLE/i)).toBeInTheDocument()
            expect(screen.queryByText(/No se pudo reproducir/i)).not.toBeInTheDocument()
        })

        it("ofrece ir a Ajustes cuando Drive se desconectó", () => {
            render(<LoadingErrorOverlay status="error" errorMsg={STREAM_DRIVE_AUTH_MSG} isBuffering={false} onClose={() => {}} />)
            expect(screen.getByText(/DRIVE DESCONECTADO/i)).toBeInTheDocument()
            expect(screen.getByText(/IR A AJUSTES/i)).toBeInTheDocument()
        })

        it("calls onClose when returning from error", () => {
            const spy = vi.fn()
            render(<LoadingErrorOverlay status="error" errorMsg="x" isBuffering={false} onClose={spy} />)
            fireEvent.click(screen.getByText(/VOLVER/i))
            expect(spy).toHaveBeenCalledTimes(1)
        })

        it("suppressLoading oculta el spinner de carga pero mantiene la pantalla de error", () => {
            const { container, rerender } = render(
                <LoadingErrorOverlay status="loading" errorMsg="" isBuffering={true} suppressLoading onClose={() => {}} />
            )
            expect(container.firstChild).toBeNull()

            rerender(
                <LoadingErrorOverlay status="error" errorMsg="Error fatal" isBuffering={false} suppressLoading onClose={() => {}} />
            )
            expect(screen.getByText("Error fatal")).toBeInTheDocument()
        })
    })

    describe("CenterPlayFlash", () => {
        it("returns nothing if null", () => {
            const { container } = render(<CenterPlayFlash flash={null} />)
            expect(container.firstChild).toBeNull()
        })
        it("renders flash element if play", () => {
            const { container } = render(<CenterPlayFlash flash="play" />)
            expect(container.firstChild).not.toBeNull()
        })
    })

    describe("SkipIntroOverlay", () => {
        it("el outro anuncia el avance al próximo episodio cuando está disponible", () => {
            const onSkip = vi.fn()
            render(<SkipIntroOverlay show skipMode="outro" hasNextEpisode onSkip={onSkip} />)
            fireEvent.click(screen.getByRole("button", { name: "Próximo episodio" }))
            expect(onSkip).toHaveBeenCalledOnce()
        })
        it("el outro nombra el próximo episodio en el botón cuando tiene título", () => {
            const onSkip = vi.fn()
            render(<SkipIntroOverlay show skipMode="outro" hasNextEpisode nextEpisodeTitle="Episodio 2" onSkip={onSkip} />)
            fireEvent.click(screen.getByRole("button", { name: "Próximo: Episodio 2" }))
            expect(onSkip).toHaveBeenCalledOnce()
        })
        it("muestra una acción manual específica para el adelanto", () => {
            const onSkip = vi.fn()
            render(<SkipIntroOverlay show skipMode="preview" onSkip={onSkip} />)
            fireEvent.click(screen.getByRole("button", { name: "Saltar adelanto" }))
            expect(onSkip).toHaveBeenCalledOnce()
        })
        it("muestra Saltar resumen como nombre accesible y permite activarlo", () => {
            const onSkip = vi.fn()
            render(<SkipIntroOverlay show skipMode="recap" onSkip={onSkip} />)
            fireEvent.click(screen.getByRole("button", { name: "Saltar resumen" }))
            expect(onSkip).toHaveBeenCalledOnce()
        })
        it("muestra Saltar intro y resumen cuando includesMergedOpRecap es true", () => {
            const onSkip = vi.fn()
            render(<SkipIntroOverlay show skipMode="intro" includesMergedOpRecap onSkip={onSkip} />)
            fireEvent.click(screen.getByRole("button", { name: "Saltar intro y resumen" }))
            expect(onSkip).toHaveBeenCalledOnce()
        })
        it("hides when show is false", () => {
            const spy = vi.fn()
            render(<SkipIntroOverlay show={false} onSkip={spy} />)
            const btn = screen.getByRole("button", { name: /saltar intro/i, hidden: true })
            // the parent div will have opacity-0 if not show
            expect(btn.parentElement).toHaveClass("opacity-0")
        })

        it("shows when show is true and triggers callback", () => {
            const spy = vi.fn()
            render(<SkipIntroOverlay show={true} onSkip={spy} />)
            const btn = screen.getByRole("button", { name: /saltar intro/i })
            expect(btn.parentElement).toHaveClass("opacity-100")
            fireEvent.click(btn)
            expect(spy).toHaveBeenCalledTimes(1)
        })
    })

    describe("SkipIntroOverlay apilado sobre la tarjeta", () => {
        it("con la tarjeta de siguiente episodio visible, el botón de créditos queda encima de ella", () => {
            const spy = vi.fn()
            render(<SkipIntroOverlay show skipMode="outro" stackAbove onSkip={spy} />)
            const btn = screen.getByRole("button", { name: /saltar créditos/i })
            expect(btn.parentElement).toHaveClass("-translate-y-[10.25rem]")
        })
    })

    describe("Cambio de stream", () => {
        it("dice cambio de fuente cuando se eligió otra fuente", () => {
            render(<LoadingErrorOverlay status="loading" errorMsg="" isBuffering={false} isStreamSwitching streamSwitchReason="source" onClose={() => {}} />)
            expect(screen.getByText("Cambiando de fuente")).toBeInTheDocument()
            expect(screen.queryByText("Cambiando pista de audio")).not.toBeInTheDocument()
        })

        it("no habla de pista de audio en el fallback de direct play", () => {
            render(<LoadingErrorOverlay status="loading" errorMsg="" isBuffering={false} isStreamSwitching streamSwitchReason="fallback" onClose={() => {}} />)
            expect(screen.getByText("Preparando el video")).toBeInTheDocument()
        })
    })

    describe("AutoSkipToastOverlay", () => {
        it("muestra Intro y resumen saltados cuando showType es intro-recap", () => {
            render(<AutoSkipToastOverlay showType="intro-recap" onUndo={() => {}} />)
            expect(screen.getByText("Intro y resumen saltados")).toBeInTheDocument()
            expect(screen.getByRole("button", { name: "Deshacer salto" })).toBeInTheDocument()
        })

        it("un segmento saltado no dice 'Reproducción pausada'", () => {
            render(<AutoSkipToastOverlay showType="segment" onUndo={() => {}} />)
            expect(screen.getByText("Segmento saltado")).toBeInTheDocument()
            expect(screen.getByRole("button", { name: "Deshacer salto" })).toBeInTheDocument()
        })

        it("se apila sobre el botón de salto y la tarjeta de siguiente episodio sin superponerse", () => {
            const { rerender } = render(<AutoSkipToastOverlay showType="intro" onUndo={() => {}} stackOffsetCount={1} controlsVisible />)
            expect(screen.getByRole("status")).toHaveClass("-translate-y-[10.25rem]")

            rerender(<AutoSkipToastOverlay showType="intro" onUndo={() => {}} stackOffsetCount={2} controlsVisible />)
            expect(screen.getByRole("status")).toHaveClass("-translate-y-[14.25rem]")
        })
    })

    describe("NextEpisodeOverlay", () => {
        const base = {
            showCountdown: false,
            countdownSeconds: 0,
            remainingProgress: 0,
            onNext: () => {},
        }

        it("la pastilla visible recibe clics", () => {
            render(<NextEpisodeOverlay {...base} show nextEpisodeTitle="Episodio 2" />)
            const boton = screen.getByRole("button", { name: /ver siguiente episodio/i })
            expect(boton.parentElement).toHaveClass("pointer-events-auto")
        })
    })

    describe("NextEpisodeLayer", () => {
        it("sin presencia (la pastilla está saliendo) no recibe clics", () => {
            render(
                <PresenceContext.Provider value={{ id: "next-episode-overlay", isPresent: false, register: () => () => {} }}>
                    <NextEpisodeLayer>
                        <button>Ver siguiente episodio</button>
                    </NextEpisodeLayer>
                </PresenceContext.Provider>
            )
            const capa = screen.getByRole("button").parentElement as HTMLElement
            expect(capa).toHaveClass("pointer-events-none")
            expect(capa).not.toHaveClass("pointer-events-auto")
        })

        it("con presencia activa recibe clics", () => {
            render(
                <PresenceContext.Provider value={{ id: "next-episode-overlay", isPresent: true, register: () => () => {} }}>
                    <NextEpisodeLayer>
                        <button>Ver siguiente episodio</button>
                    </NextEpisodeLayer>
                </PresenceContext.Provider>
            )
            const capa = screen.getByRole("button").parentElement as HTMLElement
            expect(capa).toHaveClass("pointer-events-auto")
        })
    })

    describe("EpisodeTransitionOverlay", () => {
        const idle: EpisodeTransitionState = {
            phase: "idle",
            kind: null,
            exitDurationMs: 0,
            enterDurationMs: 0,
            showLoadingIndicator: false,
        }

        it("no renderiza nada en estado idle", () => {
            const { container } = render(<EpisodeTransitionOverlay transition={idle} />)
            expect(container.firstChild).toBeNull()
        })

        it("en exiting renderiza el velo oscuro sin página intermedia ni botones", () => {
            const { container } = render(
                <EpisodeTransitionOverlay
                    transition={{
                        ...idle,
                        phase: "exiting",
                        kind: "next-episode",
                        exitDurationMs: 380,
                        enterDurationMs: 520,
                    }}
                />
            )
            const veil = container.querySelector('[data-episode-transition="exiting"][data-transition-kind="next-episode"]')
            expect(veil).toBeInTheDocument()
            expect(veil).toHaveClass("pointer-events-none")
            expect(screen.queryByText(/siguiente/i)).not.toBeInTheDocument()
            expect(screen.queryByRole("button")).not.toBeInTheDocument()
        })

        it("muestra solo un spinner discreto si loading tarda y showLoadingIndicator es true", () => {
            const loadingState: EpisodeTransitionState = {
                ...idle,
                phase: "loading",
                kind: "next-episode",
                exitDurationMs: 380,
                enterDurationMs: 520,
                showLoadingIndicator: false,
            }
            const { rerender } = render(<EpisodeTransitionOverlay transition={loadingState} />)
            expect(screen.queryByLabelText("Cargando episodio…")).not.toBeInTheDocument()

            rerender(<EpisodeTransitionOverlay transition={{ ...loadingState, showLoadingIndicator: true }} />)
            expect(screen.getByLabelText("Cargando episodio…")).toBeInTheDocument()
            expect(screen.queryByText("Cargando episodio…")).not.toBeInTheDocument()
        })

        it("en entering marca el velo como inert y pointer-events-none", () => {
            const { container } = render(
                <EpisodeTransitionOverlay
                    transition={{
                        ...idle,
                        phase: "entering",
                        kind: "skip-outro",
                        exitDurationMs: 240,
                        enterDurationMs: 340,
                    }}
                />
            )
            const veil = container.querySelector('[data-episode-transition="entering"][data-transition-kind="skip-outro"]')
            expect(veil).toBeInTheDocument()
            expect(veil).toHaveAttribute("inert")
            expect(veil).toHaveClass("pointer-events-none")
            expect(screen.queryByRole("button")).not.toBeInTheDocument()
            expect(screen.queryByText(/siguiente/i)).not.toBeInTheDocument()
        })
    })

    describe("formatPlaybackEntranceMeta & PlaybackEntranceOverlay", () => {
        const baseEntrance: PlaybackEntranceState = {
            phase: "loading",
            showLoadingIndicator: false,
            revealDurationMs: 420,
        }

        it("formatea película correctamente", () => {
            expect(formatPlaybackEntranceMeta({
                title: "Dragon Ball Super: Broly",
                episodeLabel: "Broly.mkv",
                episodeNumber: 1,
                mediaFormat: "MOVIE",
            })).toEqual({
                eyebrow: "Película",
                heading: "Dragon Ball Super: Broly",
                subtitle: null,
            })
        })

        it("formatea episodio con título propio", () => {
            expect(formatPlaybackEntranceMeta({
                title: "Dragon Ball Z",
                episodeLabel: "El secreto de Gohan",
                episodeNumber: 1,
            })).toEqual({
                eyebrow: "Dragon Ball Z · Episodio 1",
                heading: "El secreto de Gohan",
                subtitle: null,
            })
        })

        it("ignora nombre de archivo .mkv como título de episodio y muestra Episodio N", () => {
            expect(formatPlaybackEntranceMeta({
                title: "Dragon Ball",
                episodeLabel: "Dragon.Ball.E05.1080p.mkv",
                episodeNumber: 5,
                momentTitle: "Torneo de las Artes Marciales",
            })).toEqual({
                eyebrow: "Dragon Ball",
                heading: "Episodio 5",
                subtitle: "Torneo de las Artes Marciales",
            })
        })

        it("marca inert y pointer-events-none en fase revealing y retorna null en done", () => {
            const { container, rerender } = render(
                <PlaybackEntranceOverlay
                    entrance={{ ...baseEntrance, phase: "revealing" }}
                    title="Dragon Ball Z"
                    episodeLabel="Un guerrero misterioso"
                    episodeNumber={1}
                />
            )
            const veil = container.querySelector('[data-playback-entrance="revealing"]')
            expect(veil).toBeInTheDocument()
            expect(veil).toHaveAttribute("inert")
            expect(veil).toHaveClass("pointer-events-none")
            expect(screen.getByText("Dragon Ball Z · Episodio 1")).toBeInTheDocument()
            expect(screen.getByText("Un guerrero misterioso")).toBeInTheDocument()

            rerender(
                <PlaybackEntranceOverlay
                    entrance={{ ...baseEntrance, phase: "done" }}
                    title="Dragon Ball Z"
                    episodeLabel="Un guerrero misterioso"
                    episodeNumber={1}
                />
            )
            expect(container.firstChild).toBeNull()
        })
    })
})
