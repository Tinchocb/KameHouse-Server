import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type React from "react"
import { usePlayerSkip } from "./usePlayerSkip"
import { useSkipTimesStore, usePlayerStore } from "@/lib/store"
import type { AniSkipWindows, Chapter } from "./skip-windows"
import { QueryClient } from "@tanstack/react-query"
import { aniskipQueryKeys, getAniSkipTimes } from "@/api/hooks/aniskip.hooks"

const mocks = vi.hoisted(() => ({ aniskip: undefined as unknown, queryClient: undefined as QueryClient | undefined }))
vi.mock("@/api/hooks/aniskip.hooks", async (importOriginal) => ({
    ...await importOriginal<typeof import("@/api/hooks/aniskip.hooks")>(),
    useAniSkipTimes: () => ({ data: mocks.aniskip }),
    getAniSkipTimes: vi.fn(),
}))
const settingsMock = vi.hoisted(() => ({ autoPlayNextEpisode: true }))
vi.mock("@/api/hooks/settings.hooks", () => ({
    useGetSettings: () => ({ data: { library: { autoPlayNextEpisode: settingsMock.autoPlayNextEpisode } } }),
}))
vi.mock("@/api/hooks/mediastream.hooks", () => ({
    usePreloadMediastreamMediaContainer: () => ({ mutate: vi.fn() }),
}))
vi.mock("@tanstack/react-query", async (importOriginal) => ({
    ...await importOriginal<typeof import("@tanstack/react-query")>(),
    useQueryClient: () => mocks.queryClient,
}))

const card = vi.hoisted(() => ({
    value: undefined as { titleStart: number; songEnd: number } | undefined,
    spy: vi.fn(),
    prefetch: vi.fn(),
}))
vi.mock("./useDriveTitleCard", () => ({
    // Como el hook real: sin ruta de Drive no hay placa.
    useDriveTitleCard: (opts: { path?: string }) => {
        card.spy(opts)
        return opts.path ? card.value : undefined
    },
    prefetchDriveTitleCard: (...args: unknown[]) => card.prefetch(...args),
}))

function fakeVideo() {
    const v = new EventTarget() as EventTarget & Record<string, unknown>
    Object.assign(v, { currentTime: 0, duration: 1400, ended: false, paused: false })
    v.play = vi.fn(() => Promise.resolve())
    v.pause = vi.fn()
    return v
}

type Video = ReturnType<typeof fakeVideo>

function setup(over: Record<string, unknown> = {}, aniskip?: AniSkipWindows) {
    mocks.aniskip = aniskip
    const video = fakeVideo()
    const videoRef = { current: video } as unknown as React.RefObject<HTMLVideoElement | null>
    const onNextEpisode = vi.fn()
    const base = {
        videoRef,
        playableUrl: "http://x/ep1.m3u8",
        duration: 1400,
        isPlaying: true,
        malId: 5,
        episodeNumber: 1,
        chapters: [] as Chapter[],
        mediaFormat: "TV",
        autoSkipIntroPref: false,
        autoSkipOutroPref: false,
        skipStepSecondsPref: 85,
        initialProgressSeconds: 0,
        replayNonce: 0,
        isInitialProgressPending: false,
        hasNextEpisode: true,
        onNextEpisode,
        setAutoSkipIntro: vi.fn(),
        setAutoSkipOutro: vi.fn(),
        triggerControlsVisibility: vi.fn(),
    }
    const props = { ...base, ...over }
    const hook = renderHook((p: typeof props) => usePlayerSkip(p), { initialProps: props })
    return { ...hook, video: video as Video, onNextEpisode, props }
}

const OP = { op: { startTime: 10, endTime: 100 } }
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const endVideo = (v: Video) => act(() => { v.ended = true; v.dispatchEvent(new Event("ended")) })

describe("usePlayerSkip", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2026-01-01T00:00:00Z"))
        mocks.queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        vi.mocked(getAniSkipTimes).mockReset()
        settingsMock.autoPlayNextEpisode = true
        card.value = undefined
        card.spy.mockClear()
        card.prefetch.mockReset()
        useSkipTimesStore.setState({ seriesSkipTimes: {} })
        usePlayerStore.setState({ marathonMode: false })
    })
    afterEach(() => {
        mocks.queryClient?.clear()
        vi.useRealTimers()
    })

    it("el prefetch alimenta la caché que lee el siguiente episodio", async () => {
        const client = mocks.queryClient
        if (!client) throw new Error("QueryClient no inicializado")
        const prefetch = vi.spyOn(client, "prefetchQuery")
        const times = { ...OP, hasSkipTimes: true }
        vi.mocked(getAniSkipTimes).mockResolvedValue(times)
        const { result } = setup({ mediaId: 42, nextStreamUrl: "http://x/ep2.m3u8" })

        act(() => result.current.processTimeUpdates(1390, 1400))
        expect(prefetch).toHaveBeenCalledOnce()
        await prefetch.mock.results[0].value

        const queryKey = aniskipQueryKeys.times(5, 42, 2)
        expect(client.getQueryData(queryKey)).toEqual(times)
        const data = await client.fetchQuery({
            queryKey,
            queryFn: () => getAniSkipTimes({ malId: 5, mediaId: 42, episodeNumber: 2, episodeDuration: 1400 }),
            staleTime: 60_000,
        })
        expect(data).toEqual(times)
        expect(getAniSkipTimes).toHaveBeenCalledOnce()
    })

    it("resuelve las ventanas y las expone", () => {
        const { result } = setup({}, { ...OP, ed: { startTime: 1300, endTime: 1390 } })
        expect(result.current.skipTimesOp).toEqual({ startTime: 10, endTime: 100, source: "aniskip" })
        expect(result.current.skipTimesEd).toEqual({ startTime: 1300, endTime: 1390, source: "aniskip" })
    })

    it.each(["Adelanto", "Próximo capítulo", "Next episode preview"])("permite saltar %s sin descartar la escena posterior", (name) => {
        const { result, video, onNextEpisode } = setup({ chapters: [{ name, startTime: 1300, endTime: 1340 }] })
        video.currentTime = 1310
        act(() => result.current.processTimeUpdates(1310, 1400))
        expect(result.current.skipMode).toBe("preview")
        expect(result.current.skipRemainingSeconds).toBe(30)
        act(() => result.current.handleSkipIntro())
        expect(video.currentTime).toBe(1340)
        expect(onNextEpisode).not.toHaveBeenCalled()
        expect(result.current.skipMode).toBeNull()
    })

    it("el adelanto automático permite deshacer sin volver a saltarlo", async () => {
        const { result, video } = setup({ autoSkipOutroPref: true, chapters: [{ name: "Adelanto", startTime: 1300, endTime: 1340 }] })
        video.currentTime = 1310
        act(() => result.current.processTimeUpdates(1310, 1400))
        expect(video.currentTime).toBe(1340)
        act(() => result.current.undoSkip())
        expect(video.currentTime).toBe(1310)
        await tick(1000)
        act(() => result.current.processTimeUpdates(1310, 1400))
        expect(video.currentTime).toBe(1310)
        expect(result.current.skipMode).toBe("preview")
    })

    it("saltar el outro en el episodio también salta el adelanto contiguo", () => {
        const chapters = [
            { name: "Ending", startTime: 1250, endTime: 1340 },
            { name: "Adelanto", startTime: 1340, endTime: 1370 },
            { name: "Escena posterior", startTime: 1370, endTime: 1400 },
        ]
        const { result, video } = setup({ autoSkipOutroPref: true, chapters }, { ed: { startTime: 1250, endTime: 1340 } })
        video.currentTime = 1260
        act(() => result.current.processTimeUpdates(1260, 1400))
        expect(video.currentTime).toBe(1370)
        expect(result.current.showAutoSkipToast).toBe("outro")
    })

    it("skipOpening dentro del outro o adelanto también salta el adelanto contiguo", () => {
        const chapters = [
            { name: "Ending", startTime: 1250, endTime: 1340 },
            { name: "Próximo capítulo", startTime: 1340, endTime: 1370 },
        ]
        const { result, video } = setup({ hasNextEpisode: false, chapters }, { ed: { startTime: 1250, endTime: 1340 } })
        video.currentTime = 1270
        act(() => result.current.skipOpening())
        expect(video.currentTime).toBe(1370)
    })

    it("no ofrece saltar una escena postcréditos como adelanto", () => {
        const { result, video } = setup({ chapters: [{ name: "Escena posterior", startTime: 1320, endTime: 1380 }] }, { ed: { startTime: 1200, endTime: 1320 } })
        video.currentTime = 1340
        act(() => result.current.processTimeUpdates(1340, 1400))
        expect(result.current.skipMode).toBeNull()
    })

    it.each(["Resumen", "Recap", "Prólogo"])("salta %s y el opening contiguo en una sola acción", (name) => {
        const chapters = [{ name, startTime: 0, endTime: 45 }]
        const { result, video } = setup({ chapters }, { op: { startTime: 45, endTime: 135 } })
        video.currentTime = 10
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(result.current.skipMode).toBe("recap")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        expect(result.current.skipRemainingSeconds).toBe(125)
        act(() => result.current.handleSkipIntro())
        expect(video.currentTime).toBe(135)
        expect(result.current.skipMode).toBeNull()
    })

    it("saltar intro incluye el resumen que empieza al terminar el opening", () => {
        const { result, video } = setup({}, { op: { startTime: 0, endTime: 90 }, recap: { startTime: 90, endTime: 150 } })
        video.currentTime = 20
        act(() => result.current.processTimeUpdates(20, 1400))
        act(() => result.current.handleSkipIntro())
        expect(video.currentTime).toBe(150)
    })

    it("no salta escenas entre la intro y un resumen separado", () => {
        const { result, video } = setup({}, { op: { startTime: 0, endTime: 90 }, recap: { startTime: 120, endTime: 150 } })
        video.currentTime = 20
        act(() => result.current.processTimeUpdates(20, 1400))
        act(() => result.current.handleSkipIntro())
        expect(video.currentTime).toBe(90)
    })

    describe("resumen deducido de la placa del título", () => {
        const PLACA = { titleStart: 171.46, songEnd: 98.81 }
        const ANISKIP_OP = { op: { startTime: 0, endTime: 110 } }
        const DRIVE = { drivePath: "gdrive://f/ep.mkv" }

        it("con la placa del título, saltar intro cae en el fin del resumen", () => {
            card.value = PLACA
            const { result, video } = setup(DRIVE, ANISKIP_OP)
            video.currentTime = 20
            act(() => result.current.processTimeUpdates(20, 1400))
            act(() => result.current.handleSkipIntro())
            expect(video.currentTime).toBe(171.46)
        })

        it.each([20, 130])("el atajo desde %i llega a la placa", (time) => {
            card.value = PLACA
            const { result, video } = setup(DRIVE, ANISKIP_OP)
            video.currentTime = time
            act(() => result.current.skipOpening())
            expect(video.currentTime).toBe(171.46)
        })

        it("durante la ventana unificada mantiene Saltar intro y resumen sin cambiar a Saltar resumen", () => {
            card.value = PLACA
            const { result, video } = setup(DRIVE, ANISKIP_OP)
            video.currentTime = 130
            act(() => result.current.processTimeUpdates(130, 1400))
            expect(result.current.skipMode).toBe("intro")
            expect(result.current.skipIncludesMergedOpRecap).toBe(true)
            expect(result.current.skipRemainingSeconds).toBe(42)
            act(() => result.current.handleSkipIntro())
            expect(video.currentTime).toBe(171.46)
        })

        it("con salto automático de intro salta el bloque unificado y permite deshacer", () => {
            card.value = PLACA
            const { result, video } = setup({ ...DRIVE, autoSkipIntroPref: true }, ANISKIP_OP)
            video.currentTime = 130
            act(() => result.current.processTimeUpdates(130, 1400))
            expect(video.currentTime).toBe(171.46)
            expect(result.current.showAutoSkipToast).toBe("intro-recap")
            act(() => result.current.undoSkip())
            expect(video.currentTime).toBe(130)
            vi.setSystemTime(Date.now() + 2000)
            act(() => result.current.processTimeUpdates(130, 1400))
            expect(video.currentTime).toBe(130)
            expect(result.current.skipMode).toBe("intro")
            expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        })

        it.each([false, true])("placa tardía tras saltar intro, navegación manual=%s", async (manualSeek) => {
            const { result, video, rerender, props } = setup(DRIVE, ANISKIP_OP)
            video.currentTime = 20
            act(() => result.current.handleSkipIntro())
            expect(video.currentTime).toBe(110)
            if (manualSeek) act(() => result.current.checkManualSkipOverrides(115))
            video.currentTime = 115
            card.value = PLACA
            rerender(props)
            await tick(1000)
            act(() => result.current.processTimeUpdates(115, 1400))
            expect(video.currentTime).toBe(manualSeek ? 115 : 171.46)
        })

        it("una película no usa la placa", () => {
            card.value = PLACA
            const { result, video } = setup({ ...DRIVE, mediaFormat: "MOVIE" }, ANISKIP_OP)
            expect(card.spy).toHaveBeenCalled()
            expect(card.spy.mock.calls.every(([o]) => (o as { path?: string }).path === undefined)).toBe(true)
            video.currentTime = 130
            act(() => result.current.processTimeUpdates(130, 1400))
            expect(result.current.skipMode).not.toBe("recap")
        })

        it("sin placa todo sigue igual", () => {
            card.value = undefined
            const { result, video } = setup(DRIVE, ANISKIP_OP)
            video.currentTime = 130
            act(() => result.current.processTimeUpdates(130, 1400))
            expect(result.current.skipMode).not.toBe("recap")
        })
    })

    it("cerca del final precarga la placa del título del siguiente episodio de Drive", () => {
        vi.mocked(getAniSkipTimes).mockResolvedValue({ ...OP, hasSkipTimes: true })
        const { result } = setup({ nextStreamUrl: "gdrive://f/ep2.mkv" })
        act(() => result.current.processTimeUpdates(1390, 1400))
        expect(card.prefetch).toHaveBeenCalledOnce()
        expect(card.prefetch).toHaveBeenCalledWith("gdrive://f/ep2.mkv")
        act(() => result.current.processTimeUpdates(1392, 1400))
        expect(card.prefetch).toHaveBeenCalledOnce()
    })

    it("una película no precarga la placa", () => {
        vi.mocked(getAniSkipTimes).mockResolvedValue({ ...OP, hasSkipTimes: true })
        const { result } = setup({ nextStreamUrl: "gdrive://f/ep2.mkv", mediaFormat: "MOVIE" })
        act(() => result.current.processTimeUpdates(1390, 1400))
        expect(card.prefetch).not.toHaveBeenCalled()
    })

    it("antes del final no precarga la placa", () => {
        const { result } = setup({ nextStreamUrl: "gdrive://f/ep2.mkv" })
        act(() => result.current.processTimeUpdates(600, 1400))
        expect(card.prefetch).not.toHaveBeenCalled()
    })

    it("la acción del outro pasa una sola vez al siguiente episodio disponible", () => {
        const { result, video, onNextEpisode } = setup({}, { ed: { startTime: 1250, endTime: 1350 } })
        video.currentTime = 1270
        act(() => result.current.processTimeUpdates(1270, 1400))
        act(() => { result.current.handleSkipIntro(); result.current.handleSkipIntro() })
        expect(onNextEpisode).toHaveBeenCalledOnce()
        expect(video.currentTime).toBe(1270)
    })

    it.each([{ hasNextEpisode: false }, { onNextEpisode: undefined }, { mediaFormat: "MOVIE" }])("sin avance disponible solo salta los créditos: %j", (over) => {
        const { result, video, onNextEpisode } = setup(over, { ed: { startTime: 1250, endTime: 1350 } })
        video.currentTime = 1270
        act(() => result.current.processTimeUpdates(1270, 1400))
        act(() => result.current.handleSkipIntro())
        expect(onNextEpisode).not.toHaveBeenCalled()
        expect(video.currentTime).toBe(1350)
    })

    it.each(["chapters", "aniskip"])("en maratón salta el resumen de %s desde el segundo cero y permite deshacer", (source) => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup(
            { chapters: source === "chapters" ? [{ name: "Resumen", startTime: 0, endTime: 45 }] : [] },
            source === "aniskip" ? { recap: { startTime: 0, endTime: 45 } } : undefined,
        )
        act(() => result.current.processTimeUpdates(0, 1400))
        expect(video.currentTime).toBe(45)
        expect(result.current.showAutoSkipToast).toBe("recap")
        act(() => result.current.undoSkip())
        expect(video.currentTime).toBe(0)
        vi.setSystemTime(Date.now() + 2000)
        act(() => result.current.processTimeUpdates(1, 1400))
        expect(video.currentTime).toBe(0)
        expect(result.current.skipMode).toBe("recap")
    })

    it("oculta el botón al salir del resumen y no lo repite en otro episodio sin marcas", () => {
        const { result, rerender, props } = setup({}, { recap: { startTime: 0, endTime: 45 } })
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(result.current.skipMode).toBe("recap")
        act(() => result.current.processTimeUpdates(200, 1400))
        expect(result.current.skipMode).toBeNull()
        mocks.aniskip = undefined
        rerender({ ...props, episodeNumber: 2, playableUrl: "http://x/ep2.m3u8" })
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(result.current.skipMode).not.toBe("recap")
    })

    it("activar maratón durante un resumen lo salta aunque el auto-salto de intro esté apagado", () => {
        const { result, video } = setup({}, { recap: { startTime: 0, endTime: 45 } })
        video.currentTime = 10
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(result.current.skipMode).toBe("recap")
        act(() => result.current.handleSetMarathonMode(true))
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(video.currentTime).toBe(45)
        expect(result.current.skipMode).toBeNull()
    })

    it("dentro de la intro sin auto-skip muestra el botón y el tiempo restante", () => {
        const { result, video } = setup({}, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(result.current.skipMode).toBe("intro")
        expect(result.current.skipRemainingSeconds).toBeGreaterThan(0)
        expect(video.currentTime).toBe(0)
    })

    it("al salir de la ventana se apaga el botón", () => {
        const { result } = setup({}, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(result.current.skipMode).toBe("intro")
        act(() => result.current.processTimeUpdates(200, 1400))
        expect(result.current.skipMode).toBeNull()
    })

    it("con auto-skip salta la intro, avisa y solo lo hace una vez", () => {
        const { result, video } = setup({ autoSkipIntroPref: true }, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(100)
        expect(result.current.showAutoSkipToast).toBe("intro")
        expect(result.current.skipMode).toBeNull()

        video.currentTime = 0
        vi.setSystemTime(Date.now() + 2000) // fuera del enfriamiento de seek
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(0)
    })

    it("el aviso de auto-skip desaparece solo a los 3 s", async () => {
        const { result } = setup({ autoSkipIntroPref: true }, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(result.current.showAutoSkipToast).toBe("intro")
        await tick(3000)
        expect(result.current.showAutoSkipToast).toBeNull()
    })

    it("el enfriamiento tras un salto ignora las actualizaciones siguientes", () => {
        const { result, video } = setup({ autoSkipIntroPref: true }, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(100)
        video.currentTime = 0
        act(() => result.current.processTimeUpdates(20, 1400)) // dentro de los 800 ms
        expect(video.currentTime).toBe(0)
    })

    it("detecta el capítulo activo", () => {
        const chapters: Chapter[] = [
            { startTime: 0, endTime: 30, name: "Prólogo" },
            { startTime: 30, endTime: 1300, name: "Episodio" },
        ]
        const { result } = setup({ chapters })
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(result.current.activeChapter).toBe("Prólogo")
        act(() => result.current.processTimeUpdates(500, 1400))
        expect(result.current.activeChapter).toBe("Episodio")
    })

    it("cambiar de episodio reinicia el estado", () => {
        const { result, rerender, props } = setup({}, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(result.current.skipMode).toBe("intro")
        rerender({ ...props, episodeNumber: 2, playableUrl: "http://x/ep2.m3u8" })
        expect(result.current.skipMode).toBeNull()
        expect(result.current.showNextEpisode).toBe(false)
        expect(result.current.countdownSeconds).toBe(5)
    })

    it("cerca del final ofrece el siguiente episodio y cuenta hacia atrás hasta avanzar", async () => {
        const { result, video, onNextEpisode } = setup({}, { ...OP, ed: { startTime: 1300, endTime: 1390 } })
        video.currentTime = 1396
        act(() => result.current.processTimeUpdates(1396, 1400))
        expect(result.current.showNextEpisode).toBe(true)
        expect(result.current.showCountdown).toBe(true)
        expect(result.current.countdownSeconds).toBe(5)
        expect(result.current.remainingProgress).toBe(100)

        await tick(1000)
        expect(result.current.countdownSeconds).toBe(4)
        expect(result.current.remainingProgress).toBe(80)
        expect(onNextEpisode).not.toHaveBeenCalled()

        // Cada tick se programa tras renderizar: se avanza de a un segundo.
        for (let s = 3; s >= 0; s--) {
            await tick(1000)
            expect(result.current.countdownSeconds).toBe(s)
        }
        expect(onNextEpisode).toHaveBeenCalledTimes(1)
    })

    it("al terminar el video avanza al siguiente a los 1 s", async () => {
        const a = setup()
        endVideo(a.video)
        await tick(999)
        expect(a.onNextEpisode).not.toHaveBeenCalled()
        await tick(1)
        expect(a.onNextEpisode).toHaveBeenCalledTimes(1)
        a.unmount()

    })

    it("no avanza al terminar si no hay siguiente episodio o es una película", async () => {
        const a = setup({ hasNextEpisode: false })
        endVideo(a.video)
        await tick(6000)
        expect(a.onNextEpisode).not.toHaveBeenCalled()
        a.unmount()

        const b = setup({ mediaFormat: "MOVIE" })
        endVideo(b.video)
        await tick(6000)
        expect(b.onNextEpisode).not.toHaveBeenCalled()
    })

    it("en maratón la intro se salta sola aunque el auto-salto esté apagado", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup({}, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(100)
        expect(result.current.showAutoSkipToast).toBe("intro")
        expect(result.current.skipMode).toBeNull()
    })

    it("en maratón una intro heurística no se salta sola: el botón queda visible", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup({}, { op: { startTime: 10, endTime: 100 }, opSource: "heuristic" })
        video.currentTime = 20
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(20)
        expect(result.current.skipMode).toBe("intro")
    })

    it("en maratón los créditos se saltan y avanzan al siguiente episodio", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, onNextEpisode } = setup({}, { ed: { startTime: 1250, endTime: 1350 } })
        video.currentTime = 1270
        act(() => result.current.processTimeUpdates(1270, 1400))
        expect(onNextEpisode).toHaveBeenCalledOnce()
        expect(video.currentTime).toBe(1270)
    })

    it("en maratón sin siguiente episodio los créditos se saltan sin avanzar", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, onNextEpisode } = setup({ hasNextEpisode: false }, { ed: { startTime: 1250, endTime: 1350 } })
        video.currentTime = 1270
        act(() => result.current.processTimeUpdates(1270, 1400))
        expect(onNextEpisode).not.toHaveBeenCalled()
        expect(video.currentTime).toBe(1350)
        expect(result.current.showAutoSkipToast).toBe("outro")
    })

    it("en maratón un capítulo de créditos avanza al siguiente episodio", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, onNextEpisode } = setup({ chapters: [{ name: "Ending", startTime: 1300, endTime: 1390 }] })
        video.currentTime = 1310
        act(() => result.current.processTimeUpdates(1310, 1400))
        expect(onNextEpisode).toHaveBeenCalledOnce()
    })

    it("en maratón avanza en cuanto termina el video", async () => {
        usePlayerStore.setState({ marathonMode: true })
        const { video, onNextEpisode } = setup()
        endVideo(video)
        await tick(0)
        expect(onNextEpisode).toHaveBeenCalledTimes(1)
    })

    it("nunca dispara dos avances para el mismo episodio", async () => {
        const { result, video, onNextEpisode } = setup()
        endVideo(video)
        await tick(1000)
        act(() => result.current.processTimeUpdates(1399, 1400))
        await tick(6000)
        expect(onNextEpisode).toHaveBeenCalledTimes(1)
    })

    it("skipOpening lleva al final de la intro y, fuera de ella, avanza el paso configurado", () => {
        const { result, video } = setup({}, OP)
        video.currentTime = 40
        act(() => result.current.skipOpening())
        expect(video.currentTime).toBe(100)

        video.currentTime = 300
        act(() => result.current.skipOpening())
        expect(video.currentTime).toBe(385) // 300 + skipStepSecondsPref (85)
    })

    it("undoSkip vuelve a donde estaba antes de un auto-skip", () => {
        const { result, video } = setup({ autoSkipIntroPref: true }, OP)
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(100)
        act(() => result.current.undoSkip())
        expect(video.currentTime).toBe(20)
        expect(result.current.showAutoSkipToast).toBeNull()
    })

    it("undoSkip no hace nada si no hubo un salto previo", () => {
        const { result, video } = setup({}, OP)
        video.currentTime = 55
        act(() => result.current.undoSkip())
        expect(video.currentTime).toBe(55)
    })

    it("tras el auto-salto por capítulo el botón de intro se apaga (misma ventana que el botón)", () => {
        const chapters: Chapter[] = [{ startTime: 0, endTime: 80, name: "OP" }]
        const { result, video } = setup(
            { autoSkipIntroPref: true, chapters },
            { op: { startTime: 0, endTime: 90 }, opSource: "heuristic" },
        )
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(80)
        expect(result.current.showAutoSkipToast).toBe("intro")

        vi.setSystemTime(Date.now() + 2000) // fuera del enfriamiento de seek
        act(() => result.current.processTimeUpdates(80.2, 1400))
        expect(result.current.skipMode).toBeNull()
    })

    it("con autoSkipOutroPref avanza al siguiente episodio cuando no hay escena post-créditos", () => {
        const requestNextEpisodeTransition = vi.fn((commit: () => void) => {
            commit()
            return true
        })
        const { result, video, onNextEpisode } = setup(
            { autoSkipOutroPref: true, requestNextEpisodeTransition },
            { ed: { startTime: 1250, endTime: 1350 } }
        )
        video.currentTime = 1260
        act(() => result.current.processTimeUpdates(1260, 1400))
        expect(requestNextEpisodeTransition).toHaveBeenCalledOnce()
        expect(onNextEpisode).toHaveBeenCalledOnce()
    })

    it("con autoSkipOutroPref y escena post-créditos salta dentro del episodio usando requestOutroSkipTransition", () => {
        const requestNextEpisodeTransition = vi.fn()
        const requestOutroSkipTransition = vi.fn((commit: () => void, opts?: { onReveal?: () => void }) => {
            commit()
            opts?.onReveal?.()
            return true
        })
        const chapters: Chapter[] = [
            { startTime: 1250, endTime: 1340, name: "Ending" },
            { startTime: 1340, endTime: 1385, name: "Escena posterior" },
        ]
        const { result, video, onNextEpisode } = setup(
            { autoSkipOutroPref: true, chapters, requestNextEpisodeTransition, requestOutroSkipTransition },
            { ed: { startTime: 1250, endTime: 1340 } }
        )
        video.currentTime = 1260
        act(() => result.current.processTimeUpdates(1260, 1400))
        expect(requestNextEpisodeTransition).not.toHaveBeenCalled()
        expect(onNextEpisode).not.toHaveBeenCalled()
        expect(requestOutroSkipTransition).toHaveBeenCalledOnce()
        expect(video.currentTime).toBe(1340)
        expect(result.current.showAutoSkipToast).toBe("outro")
    })

    it("sin siguiente episodio salta el outro dentro del episodio usando requestOutroSkipTransition", () => {
        const requestOutroSkipTransition = vi.fn((commit: () => void, opts?: { onReveal?: () => void }) => {
            commit()
            opts?.onReveal?.()
            return true
        })
        const { result, video, onNextEpisode } = setup(
            { hasNextEpisode: false, autoSkipOutroPref: true, requestOutroSkipTransition },
            { ed: { startTime: 1250, endTime: 1350 } }
        )
        video.currentTime = 1260
        act(() => result.current.processTimeUpdates(1260, 1400))
        expect(onNextEpisode).not.toHaveBeenCalled()
        expect(requestOutroSkipTransition).toHaveBeenCalledOnce()
        expect(video.currentTime).toBe(1350)
        expect(result.current.showAutoSkipToast).toBe("outro")
    })

    it("cancelar un auto-avance durante exiting resetea el guard pero suprime el re-disparo inmediato", () => {
        usePlayerStore.setState({ marathonMode: true })
        let savedOnCancel: (() => void) | undefined
        const requestNextEpisodeTransition = vi.fn((_commit: () => void, opts?: { onCancel?: () => void }) => {
            savedOnCancel = opts?.onCancel
            return true
        })
        const { result, video, onNextEpisode } = setup(
            { requestNextEpisodeTransition },
            { ed: { startTime: 1250, endTime: 1350 } }
        )
        video.currentTime = 1260
        act(() => result.current.processTimeUpdates(1260, 1400))
        expect(requestNextEpisodeTransition).toHaveBeenCalledTimes(1)

        // Usuario cancela la transición
        act(() => savedOnCancel?.())
        expect(onNextEpisode).not.toHaveBeenCalled()

        // El siguiente timeupdate en el outro no debe re-disparar la transición automática
        act(() => result.current.processTimeUpdates(1262, 1400))
        expect(requestNextEpisodeTransition).toHaveBeenCalledTimes(1)

        // El click manual en el botón sí vuelve a funcionar porque el guard se limpió
        act(() => result.current.advanceToNextEpisode())
        expect(requestNextEpisodeTransition).toHaveBeenCalledTimes(2)
    })

    it("tryEagerStartSkip salta intro en t=0 con maratón o autoSkipIntro y respeta cold opens (startTime > 2)", () => {
        usePlayerStore.setState({ marathonMode: true })
        const a = setup({}, { op: { startTime: 0, endTime: 90 } })
        a.video.currentTime = 0
        let skipped = false
        act(() => {
            skipped = a.result.current.tryEagerStartSkip()
        })
        expect(skipped).toBe(true)
        expect(a.video.currentTime).toBe(90)
        expect(a.result.current.showAutoSkipToast).toBe("intro")
        a.unmount()

        // Cold open (intro empieza en 45s) no debe saltarse en t=0
        const b = setup({}, { op: { startTime: 45, endTime: 135 } })
        b.video.currentTime = 0
        let coldSkipped = true
        act(() => {
            coldSkipped = b.result.current.tryEagerStartSkip()
        })
        expect(coldSkipped).toBe(false)
        expect(b.video.currentTime).toBe(0)
    })

    it("activa shouldPrestageNext cerca del outro y expone autoStartOffset en maratón", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup({}, { op: { startTime: 0, endTime: 90 }, ed: { startTime: 1300, endTime: 1390 } })
        expect(result.current.autoStartOffset).toBe(90)
        expect(result.current.shouldPrestageNext).toBe(false)

        video.currentTime = 1265
        act(() => result.current.processTimeUpdates(1265, 1400))
        expect(result.current.shouldPrestageNext).toBe(true)
    })

    it("no quema hasAutoSkippedIntroRef con readyState=0 y sí salta al cargar metadata (readyState>=1)", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup({}, { op: { startTime: 0, endTime: 90 } })
        video.readyState = 0
        video.currentTime = 0
        act(() => result.current.processTimeUpdates(0, 1400))
        expect(video.currentTime).toBe(0)

        video.readyState = 1
        video.currentTime = 5
        act(() => result.current.processTimeUpdates(5, 1400))
        expect(video.currentTime).toBe(90)
        expect(result.current.showAutoSkipToast).toBe("intro")
    })

    it("encadena recap y OP solapados en un solo salto (caso DBZ ep 1)", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup(
            {},
            { recap: { startTime: 123, endTime: 185 }, op: { startTime: 126, endTime: 216 } },
        )
        video.currentTime = 125
        act(() => result.current.processTimeUpdates(125, 1468))
        expect(video.currentTime).toBe(216)
        expect(result.current.showAutoSkipToast).toBe("intro-recap")
    })

    it("al cambiar de episodio en maratón limpia flags antes de tryEagerStartSkip", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, rerender, props } = setup({}, { op: { startTime: 0, endTime: 90 } })
        video.currentTime = 20
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(video.currentTime).toBe(90)

        video.currentTime = 0
        video.readyState = 1
        rerender({ ...props, episodeNumber: 2, playableUrl: "http://x/ep2.m3u8" })
        let skipped = false
        act(() => {
            skipped = result.current.tryEagerStartSkip()
        })
        expect(skipped).toBe(true)
        expect(video.currentTime).toBe(90)
    })

    it.each(["MOVIE", "OVA", "SPECIAL"])("deshabilita el modo maratón en películas (%s) sin alterar saltos ni el store", (mediaFormat) => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup(
            {
                mediaFormat,
                chapters: [
                    { name: "Intro", startTime: 0, endTime: 85, type: "opening" },
                    { name: "Ending", startTime: 5000, endTime: 5300, type: "ending" },
                ],
            },
            { op: { startTime: 0, endTime: 85 } },
        )
        video.currentTime = 10
        act(() => result.current.processTimeUpdates(10, 5400))
        expect(video.currentTime).toBe(10)

        act(() => {
            usePlayerStore.setState({ marathonMode: false })
            result.current.handleSetMarathonMode(true)
        })
        expect(usePlayerStore.getState().marathonMode).toBe(false)
    })

    it("funde OP y resumen con un hueco de hasta 5s en ambos sentidos (auto-skip y manual)", () => {
        // OP -> 3s hueco -> Recap
        const a = setup(
            { autoSkipIntroPref: true },
            { op: { startTime: 0, endTime: 90 }, recap: { startTime: 93, endTime: 145 } },
        )
        a.video.currentTime = 15
        act(() => a.result.current.processTimeUpdates(15, 1400))
        expect(a.video.currentTime).toBe(145)
        a.unmount()

        // Recap -> 4s hueco -> OP (click manual)
        const b = setup(
            {},
            { recap: { startTime: 0, endTime: 40 }, op: { startTime: 44, endTime: 134 } },
        )
        b.video.currentTime = 10
        act(() => b.result.current.processTimeUpdates(10, 1400))
        expect(b.result.current.skipMode).toBe("recap")
        act(() => b.result.current.handleSkipIntro())
        expect(b.video.currentTime).toBe(134)
    })

    it("salta desde el segundo 00 cuando la intro viene marcada en ~00:05 y muestra el botón sin retraso de 1s", () => {
        // Con auto-skip encendido: eager skip en t=0, autoStartOffset y processTimeUpdates
        const auto = setup({ autoSkipIntroPref: true }, { op: { startTime: 5, endTime: 95 } })
        expect(auto.result.current.autoStartOffset).toBe(95)
        auto.video.currentTime = 0
        let eagerSkipped = false
        act(() => { eagerSkipped = auto.result.current.tryEagerStartSkip() })
        expect(eagerSkipped).toBe(true)
        expect(auto.video.currentTime).toBe(95)
        auto.unmount()

        // Con auto-skip apagado: botón visible desde t=0 (sin esperar startTime + 1)
        const manual = setup({}, { op: { startTime: 5, endTime: 95 } })
        manual.video.currentTime = 0
        act(() => manual.result.current.processTimeUpdates(0, 1400))
        expect(manual.result.current.skipMode).toBe("intro")
    })

    it("no salta en t=0 una intro en 00:05 si hay un capítulo previo (cold open)", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup(
            { chapters: [{ name: "Escena inicial", startTime: 0, endTime: 4.8 }] },
            { op: { startTime: 5, endTime: 95 } },
        )
        expect(result.current.autoStartOffset).toBe(0)
        video.currentTime = 0
        let eagerSkipped = true
        act(() => { eagerSkipped = result.current.tryEagerStartSkip() })
        expect(eagerSkipped).toBe(false)
        video.currentTime = 1
        video.currentTime = 1
        act(() => result.current.processTimeUpdates(1, 1400))
        expect(video.currentTime).toBe(1)
        video.currentTime = 5
        act(() => result.current.processTimeUpdates(5, 1400))
        expect(video.currentTime).toBe(95)
    })

    it("capítulo de intro no dispara doble salto si una fuente medida termina unos segundos después, y capítulo gana a AniSkip", async () => {
        const chapters: Chapter[] = [{ name: "Opening", startTime: 0, endTime: 88 }]
        const { result, video, unmount } = setup(
            { autoSkipIntroPref: true, chapters },
            { op: { startTime: 0, endTime: 92 }, opSource: "animethemes" },
        )
        video.currentTime = 10
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(video.currentTime).toBe(92)
        await tick(1000)
        act(() => result.current.processTimeUpdates(92, 1400))
        expect(video.currentTime).toBe(92)
        unmount()

        // Con AniSkip comunitario desplazado (DBS E110), el capítulo BD embebido gana
        const dbs = setup(
            { autoSkipIntroPref: true, chapters: [{ name: "OP 02", startTime: 0, endTime: 84.62, type: "opening" }] },
            { op: { startTime: 4.99, endTime: 94.99 }, opSource: "aniskip" },
        )
        dbs.video.currentTime = 10
        act(() => dbs.result.current.processTimeUpdates(10, 1371.51))
        expect(dbs.video.currentTime).toBe(84.62)
        dbs.unmount()
    })

    it("no salta de golpe en mitad del resumen si titleCard llega >10s después de pulsar Saltar intro con autoSkipIntro apagado", async () => {
        const { result, video, rerender, props } = setup(
            { drivePath: "gdrive://f/ep111.mkv", autoSkipIntroPref: false },
            { op: { startTime: 0, endTime: 85 } },
        )
        video.currentTime = 20
        act(() => result.current.handleSkipIntro())
        expect(video.currentTime).toBe(85)

        // Pasan 12s con el usuario viendo el resumen y luego llega la placa tardía (165.88s)
        await tick(12_000)
        video.currentTime = 97
        card.value = { titleStart: 165.88, songEnd: 83.63 }
        rerender(props)
        act(() => result.current.processTimeUpdates(97, 1372))
        expect(video.currentTime).toBe(97)
    })

    it("precarga la placa del título del siguiente episodio usando el hint del fin del OP conocido", () => {
        vi.mocked(getAniSkipTimes).mockResolvedValue({ ...OP, hasSkipTimes: true })
        const { result } = setup(
            { nextStreamUrl: "gdrive://f/ep111.mkv" },
            { op: { startTime: 0, endTime: 85.12 } },
        )
        act(() => result.current.processTimeUpdates(1390, 1400))
        expect(card.prefetch).toHaveBeenCalledOnce()
        expect(card.prefetch).toHaveBeenCalledWith("gdrive://f/ep111.mkv", 80)
    })

    it("mantiene pendingOpeningEndRef si un seek por keyframe aterriza hasta 4s antes y llega placa tardía", async () => {
        const { result, video, rerender, props } = setup({ drivePath: "gdrive://f/ep.mkv" }, { op: { startTime: 0, endTime: 110 } })
        video.currentTime = 20
        act(() => result.current.handleSkipIntro())
        expect(video.currentTime).toBe(110)

        // Keyframe aterriza en 107s y la placa llega después
        video.currentTime = 107
        card.value = { titleStart: 171.46, songEnd: 98.81 }
        rerender(props)
        await tick(1000)
        video.currentTime = 112
        act(() => result.current.processTimeUpdates(112, 1400))
        expect(video.currentTime).toBe(171.46)
    })

    it("salta el outro hasta el final completo del episodio y mantiene el botón activo hasta el último segundo", () => {
        const a = setup(
            { hasNextEpisode: false, autoSkipOutroPref: true },
            { ed: { startTime: 1300, endTime: 1400 } },
        )
        a.video.currentTime = 1310
        act(() => a.result.current.processTimeUpdates(1310, 1400))
        expect(a.video.currentTime).toBe(1400)
        a.unmount()

        const b = setup({ hasNextEpisode: false }, { ed: { startTime: 1300, endTime: 1400 } })
        b.video.currentTime = 1397
        act(() => b.result.current.processTimeUpdates(1397, 1400))
        expect(b.result.current.skipMode).toBe("outro")
        act(() => b.result.current.handleSkipIntro())
        expect(b.video.currentTime).toBe(1400)
    })

    it("pausa en lugar de llamar play() al saltar el outro/preview hasta el final completo del archivo", () => {
        usePlayerStore.setState({ marathonMode: true })
        const a = setup({ hasNextEpisode: false }, { ed: { startTime: 1300, endTime: 1400 } })
        a.video.currentTime = 1310
        act(() => a.result.current.processTimeUpdates(1310, 1400))
        expect(a.video.currentTime).toBe(1400)
        expect(a.video.pause).toHaveBeenCalled()
        expect(a.video.play).not.toHaveBeenCalled()
        a.unmount()

        const b = setup(
            { hasNextEpisode: false, chapters: [{ name: "Adelanto", startTime: 1370, endTime: 1400 }] },
        )
        b.video.currentTime = 1380
        act(() => b.result.current.processTimeUpdates(1380, 1400))
        expect(b.video.currentTime).toBe(1400)
        expect(b.video.pause).toHaveBeenCalled()
        expect(b.video.play).not.toHaveBeenCalled()
    })

    it("marca completed=true en avance por outro en maratón y false en salto manual a mitad de episodio", () => {
        usePlayerStore.setState({ marathonMode: true })
        const onBeforeDirectAdvance = vi.fn()
        const a = setup({ onBeforeDirectAdvance }, { ed: { startTime: 1250, endTime: 1400 } })
        a.video.currentTime = 1260
        act(() => a.result.current.processTimeUpdates(1260, 1400))
        expect(onBeforeDirectAdvance).toHaveBeenCalledWith({ completed: true })
        a.unmount()

        const onBeforeManual = vi.fn()
        const b = setup({ onBeforeDirectAdvance: onBeforeManual }, { ed: { startTime: 1250, endTime: 1400 } })
        b.video.currentTime = 300
        act(() => b.result.current.advanceToNextEpisode())
        expect(onBeforeManual).toHaveBeenCalledWith(undefined)
    })

    it("no dispara onNextEpisode cuando hasNextEpisode es false (p. ej. último ítem de GlobalQueue)", () => {
        const onNextEpisode = vi.fn()
        const { result } = setup({ hasNextEpisode: false, onNextEpisode })
        act(() => result.current.advanceToNextEpisode())
        expect(onNextEpisode).not.toHaveBeenCalled()
        expect(result.current.showNextEpisode).toBe(false)
    })

    it("capítulo de outro no hace seek local si ya hay una transición de siguiente episodio en curso", () => {
        usePlayerStore.setState({ marathonMode: true })
        let savedOnCancel: (() => void) | undefined
        const requestNextEpisodeTransition = vi.fn((_commit: () => void, opts?: { onCancel?: () => void }) => {
            savedOnCancel = opts?.onCancel
            return true
        })
        const chapters: Chapter[] = [{ name: "Ending", startTime: 1300, endTime: 1390 }]
        const { result, video } = setup({ chapters, requestNextEpisodeTransition })

        // Inicia avance en 1310 (fase exiting)
        video.currentTime = 1310
        act(() => result.current.processTimeUpdates(1310, 1400))
        expect(requestNextEpisodeTransition).toHaveBeenCalledTimes(1)

        // Nuevo timeupdate en capítulo outro no debe buscar a 1390 mientras sale
        video.currentTime = 1315
        act(() => result.current.processTimeUpdates(1315, 1400))
        expect(video.currentTime).toBe(1315)

        // Si el usuario cancela, tampoco re-dispara automáticamente a los 3s del final
        act(() => savedOnCancel?.())
        video.currentTime = 1398
        act(() => result.current.processTimeUpdates(1398, 1400))
        expect(requestNextEpisodeTransition).toHaveBeenCalledTimes(1)
    })

    it("handleSetMarathonMode(true) no re-dispara intro ni avanza prematuramente en ED heurístico", async () => {
        const requestNextEpisodeTransition = vi.fn(() => true)
        const a = setup({ requestNextEpisodeTransition }, { op: { startTime: 0, endTime: 90 } })
        a.video.currentTime = 20
        act(() => a.result.current.handleSetMarathonMode(true))
        expect(a.video.currentTime).toBe(90)

        // Keyframe aterriza 2s antes del final de la intro; tras cooldown no debe re-saltar
        a.video.currentTime = 88
        await tick(1000)
        act(() => a.result.current.processTimeUpdates(88, 1400))
        expect(a.video.currentTime).toBe(88)
        a.unmount()

        const onNext = vi.fn()
        const b = setup({ onNextEpisode: onNext }, { ed: { startTime: 1305, endTime: 1400 }, edSource: "heuristic" })
        b.video.currentTime = 1320
        act(() => b.result.current.handleSetMarathonMode(true))
        expect(onNext).not.toHaveBeenCalled()
    })

    it("al cambiar de episodio en maratón limpia el toast de auto-skip y el capítulo activo", () => {
        usePlayerStore.setState({ marathonMode: true })
        const chapters: Chapter[] = [{ name: "Opening", startTime: 0, endTime: 90 }]
        const { result, video, rerender, props } = setup({ chapters }, { op: { startTime: 0, endTime: 90 } })
        video.currentTime = 10
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(result.current.showAutoSkipToast).toBe("intro")

        rerender({ ...props, episodeNumber: 2, playableUrl: "http://x/ep2.m3u8", chapters: [] })
        expect(result.current.showAutoSkipToast).toBeNull()
        expect(result.current.activeChapter).toBeNull()
    })

    it("prefetchea AniSkip usando nextMediaId/nextMalId/nextEpisodeNumber en cruces de serie o cola", () => {
        vi.mocked(getAniSkipTimes).mockResolvedValue({ ...OP, hasSkipTimes: true })
        const { result } = setup({
            mediaId: 10,
            malId: 100,
            episodeNumber: 153,
            nextMediaId: 20,
            nextMalId: 200,
            nextEpisodeNumber: 1,
            nextStreamUrl: "http://x/dbz-ep1.mkv",
        })
        act(() => result.current.processTimeUpdates(1390, 1400))
        expect(getAniSkipTimes).toHaveBeenCalledWith({
            malId: 200,
            mediaId: 20,
            episodeNumber: 1,
            episodeDuration: 0,
        })
    })

    it("una película dentro de una cola activa en maratón avanza al terminar pero no inventa intros de TV", async () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, onNextEpisode } = setup({
            mediaFormat: "MOVIE",
            isQueuePlayback: true,
            hasNextEpisode: true,
        })
        video.currentTime = 20
        act(() => result.current.processTimeUpdates(20, 5400))
        expect(video.currentTime).toBe(20)

        endVideo(video)
        await tick(0)
        expect(onNextEpisode).toHaveBeenCalledOnce()
    })

    it("activa shouldPrestageNext antes del ED en modo maratón y lo limpia al pasar a playableUrl vacío", () => {
        vi.mocked(getAniSkipTimes).mockResolvedValue({ ...OP, hasSkipTimes: true })
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, rerender, props } = setup(
            { nextStreamUrl: "http://x/ep2.mkv" },
            { ed: { startTime: 1300, endTime: 1400 } },
        )
        video.currentTime = 1230
        act(() => result.current.processTimeUpdates(1230, 1400))
        expect(result.current.shouldPrestageNext).toBe(false)

        // 55s antes de activeEd.startTime (1300) → prestage activo antes del salto temprano de maratón
        video.currentTime = 1245
        act(() => result.current.processTimeUpdates(1245, 1400))
        expect(result.current.shouldPrestageNext).toBe(true)

        // Al pasar al episodio 2 mientras playableUrl está "" (cargando en servidor), limpia shouldPrestageNext de inmediato
        rerender({ ...props, episodeNumber: 2, playableUrl: "" })
        expect(result.current.shouldPrestageNext).toBe(false)
    })

    it("protege initialProgressSeconds (>6s) de continuidad frente al auto-skip y tryEagerStartSkip", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video } = setup(
            { initialProgressSeconds: 25 },
            { op: { startTime: 0, endTime: 90 } },
        )
        video.currentTime = 25
        let eagerSkipped = true
        act(() => { eagerSkipped = result.current.tryEagerStartSkip() })
        expect(eagerSkipped).toBe(false)

        act(() => result.current.processTimeUpdates(25, 1400))
        expect(video.currentTime).toBe(25)
    })

    it("placa de título tardía tras auto-skip de intro salta el resumen inmediatamente sin quedar bloqueada por cooldown", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, rerender, props } = setup(
            { drivePath: "gdrive://f/ep.mkv" },
            { op: { startTime: 0, endTime: 90 } },
        )
        video.currentTime = 5
        act(() => result.current.processTimeUpdates(5, 1400))
        expect(video.currentTime).toBe(90)

        // 200ms después (dentro de SEEK_COOLDOWN_MS=800ms) llega la placa del título 90..155
        vi.advanceTimersByTime(200)
        card.value = { titleStart: 155, songEnd: 90 }
        rerender(props)
        video.currentTime = 90.2
        act(() => result.current.processTimeUpdates(90.2, 1400))
        expect(video.currentTime).toBe(155)
        expect(result.current.showAutoSkipToast).toBe("recap")
    })

    it("expone skipIncludesMergedOpRecap cuando OP y resumen contiguo se fusionan y se reinicia con replayNonce", () => {
        const { result, video, rerender, props } = setup(
            {},
            { op: { startTime: 0, endTime: 90 }, recap: { startTime: 90, endTime: 150 } },
        )
        video.currentTime = 20
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(result.current.skipMode).toBe("intro")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)

        act(() => { usePlayerStore.setState({ marathonMode: true }) })
        act(() => result.current.processTimeUpdates(20, 1400))
        expect(result.current.showAutoSkipToast).toBe("intro-recap")

        // Mismo playableUrl con replayNonce=1 (repeat-one) limpia flags y toast
        rerender({ ...props, replayNonce: 1 })
        expect(result.current.showAutoSkipToast).toBeNull()
        expect(result.current.skipMode).toBeNull()
        expect(result.current.skipIncludesMergedOpRecap).toBe(false)
    })

    it("no auto-salta la intro mientras isInitialProgressPending es true y respeta el resume tardío (450s)", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, rerender, props } = setup(
            { isInitialProgressPending: true, initialProgressSeconds: 0 },
            { op: { startTime: 0, endTime: 90 } },
        )
        video.currentTime = 0
        let eagerSkipped = true
        act(() => { eagerSkipped = result.current.tryEagerStartSkip() })
        expect(eagerSkipped).toBe(false)
        expect(video.currentTime).toBe(0)

        video.currentTime = 1
        act(() => result.current.processTimeUpdates(1, 1400))
        expect(video.currentTime).toBe(1)

        // Llega continuidad con 450s: no debe saltar ni sobrescribirse
        rerender({ ...props, isInitialProgressPending: false, initialProgressSeconds: 450 })
        video.currentTime = 450
        act(() => result.current.processTimeUpdates(450, 1400))
        expect(video.currentTime).toBe(450)
    })

    it("cuando isInitialProgressPending resuelve a 0s en un episodio nuevo dentro del OP, auto-salta la intro", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, rerender, props } = setup(
            { isInitialProgressPending: true, initialProgressSeconds: 0 },
            { op: { startTime: 0, endTime: 90 } },
        )
        video.currentTime = 1
        video.currentTime = 1
        act(() => result.current.processTimeUpdates(1, 1400))
        expect(video.currentTime).toBe(1)

        rerender({ ...props, isInitialProgressPending: false, initialProgressSeconds: 0 })
        act(() => result.current.processTimeUpdates(1, 1400))
        expect(video.currentTime).toBe(90)
    })

    it("mantiene cuenta regresiva, progreso y botón continuos en OP->Recap con hueco de 10s sin parpadeo ni reinicio", () => {
        const { result, video } = setup(
            {},
            { op: { startTime: 0, endTime: 90 }, recap: { startTime: 100, endTime: 150 } },
        )

        // Dentro del OP: cuenta regresiva apunta al final completo (150s)
        video.currentTime = 30
        act(() => result.current.processTimeUpdates(30, 1400))
        expect(result.current.skipMode).toBe("intro")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        expect(result.current.skipRemainingSeconds).toBe(120)
        expect(result.current.segmentProgress).toBe(20)

        // En el hueco de 10s entre OP y resumen: el botón NO desaparece y sigue continuo
        video.currentTime = 95
        act(() => result.current.processTimeUpdates(95, 1400))
        expect(result.current.skipMode).toBe("intro")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        expect(result.current.skipRemainingSeconds).toBe(55)
        expect(result.current.segmentProgress).toBe(63)

        // Ya dentro del resumen: NO cambia de etiqueta ni reinicia cuenta regresiva
        video.currentTime = 120
        act(() => result.current.processTimeUpdates(120, 1400))
        expect(result.current.skipMode).toBe("intro")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        expect(result.current.skipRemainingSeconds).toBe(30)
        expect(result.current.segmentProgress).toBe(80)

        // Click o tecla [S] dentro del bloque salta directo al final (150s)
        act(() => result.current.handleSkipIntro())
        expect(video.currentTime).toBe(150)
        expect(result.current.skipMode).toBeNull()
    })

    it("mantiene cuenta regresiva y botón continuos en Recap->OP con hueco de 10s y protege seek manual en el hueco", () => {
        const { result, video } = setup(
            { autoSkipIntroPref: false },
            { recap: { startTime: 0, endTime: 40 }, op: { startTime: 50, endTime: 140 } },
        )

        video.currentTime = 10
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(result.current.skipMode).toBe("recap")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        expect(result.current.skipRemainingSeconds).toBe(130)

        // En el hueco (45s) y luego dentro del OP (60s): mismo modo y cuenta continua
        video.currentTime = 45
        act(() => result.current.processTimeUpdates(45, 1400))
        expect(result.current.skipMode).toBe("recap")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        expect(result.current.skipRemainingSeconds).toBe(95)

        video.currentTime = 60
        act(() => result.current.processTimeUpdates(60, 1400))
        expect(result.current.skipMode).toBe("recap")
        expect(result.current.skipIncludesMergedOpRecap).toBe(true)
        expect(result.current.skipRemainingSeconds).toBe(80)

        // Seek manual dentro del hueco suprime auto-salto tanto de resumen como de OP
        const autoSetup = setup(
            { autoSkipIntroPref: true },
            { recap: { startTime: 0, endTime: 40 }, op: { startTime: 50, endTime: 140 } },
        )
        act(() => autoSetup.result.current.checkManualSkipOverrides(45))
        vi.setSystemTime(Date.now() + 2000)
        autoSetup.video.currentTime = 55
        act(() => autoSetup.result.current.processTimeUpdates(55, 1400))
        expect(autoSetup.video.currentTime).toBe(55)
    })

    it("mantiene separados OP y resumen cuando hay escena de 30s o capítulo narrativo intermedio", () => {
        const a = setup(
            {},
            { op: { startTime: 0, endTime: 90 }, recap: { startTime: 120, endTime: 150 } },
        )
        a.video.currentTime = 20
        act(() => a.result.current.processTimeUpdates(20, 1400))
        expect(a.result.current.skipMode).toBe("intro")
        expect(a.result.current.skipIncludesMergedOpRecap).toBe(false)
        expect(a.result.current.skipRemainingSeconds).toBe(70)

        a.video.currentTime = 105 // escena intermedia de 30s
        act(() => a.result.current.processTimeUpdates(105, 1400))
        expect(a.result.current.skipMode).toBeNull()

        a.video.currentTime = 125 // resumen separado
        act(() => a.result.current.processTimeUpdates(125, 1400))
        expect(a.result.current.skipMode).toBe("recap")
        expect(a.result.current.skipIncludesMergedOpRecap).toBe(false)
        expect(a.result.current.skipRemainingSeconds).toBe(25)
        a.unmount()

        // Capítulo narrativo entre OP y Recap con hueco de 10s también los separa
        const b = setup(
            { chapters: [{ name: "Escena", startTime: 90, endTime: 100 }] },
            { op: { startTime: 0, endTime: 90 }, recap: { startTime: 100, endTime: 150 } },
        )
        b.video.currentTime = 95
        act(() => b.result.current.processTimeUpdates(95, 1400))
        expect(b.result.current.skipMode).toBeNull()
        b.video.currentTime = 110
        act(() => b.result.current.processTimeUpdates(110, 1400))
        expect(b.result.current.skipMode).toBe("recap")
        expect(b.result.current.skipRemainingSeconds).toBe(40)
    })

    it("suprime OP heurístico (0..85) cuando hay resumen real y unifica tryEagerStartSkip con toast intro-recap", () => {
        const heuristicPlusRecap = setup(
            {},
            { op: { startTime: 0, endTime: 85 }, opSource: "heuristic", recap: { startTime: 100, endTime: 150 } },
        )
        heuristicPlusRecap.video.currentTime = 20
        act(() => heuristicPlusRecap.result.current.processTimeUpdates(20, 1400))
        expect(heuristicPlusRecap.result.current.skipMode).toBeNull()
        heuristicPlusRecap.video.currentTime = 110
        act(() => heuristicPlusRecap.result.current.processTimeUpdates(110, 1400))
        expect(heuristicPlusRecap.result.current.skipMode).toBe("recap")
        expect(heuristicPlusRecap.result.current.skipIncludesMergedOpRecap).toBe(false)
        expect(heuristicPlusRecap.result.current.skipRemainingSeconds).toBe(40)
        heuristicPlusRecap.unmount()

        // Eager start skip en t=0 salta OP + hueco 10s + Recap y muestra toast intro-recap
        const eager = setup(
            { autoSkipIntroPref: true },
            { op: { startTime: 4, endTime: 90 }, recap: { startTime: 100, endTime: 150 } },
        )
        eager.video.currentTime = 0
        let skipped = false
        act(() => { skipped = eager.result.current.tryEagerStartSkip() })
        expect(skipped).toBe(true)
        expect(eager.video.currentTime).toBe(150)
        expect(eager.result.current.showAutoSkipToast).toBe("intro-recap")
        eager.unmount()
    })

    it("tryEagerStartSkip completa 90s -> 155s detrás de la cortina negra cuando el resumen llega antes de revelar", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, rerender, props } = setup(
            {},
            { op: { startTime: 0, endTime: 90 } },
        )
        // Simulamos que autoStartOffset posicionó en opEnd=90 antes de tener el resumen
        video.currentTime = 90
        act(() => result.current.processTimeUpdates(90, 1400))

        // Llega el resumen contiguo mientras la cortina de transición sigue activa
        mocks.aniskip = { op: { startTime: 0, endTime: 90 }, recap: { startTime: 90, endTime: 155 } }
        rerender(props)

        let skipped = false
        act(() => { skipped = result.current.tryEagerStartSkip() })
        expect(skipped).toBe(true)
        expect(video.currentTime).toBe(155)
        expect(result.current.showAutoSkipToast).toBe("intro-recap")
    })

    it("handleSetMarathonMode(true) en mitad del OP encadena inmediatamente un resumen tardío (<800ms)", () => {
        const { result, video, rerender, props } = setup(
            {},
            { op: { startTime: 0, endTime: 90 } },
        )
        video.currentTime = 20
        act(() => result.current.handleSetMarathonMode(true))
        expect(video.currentTime).toBe(90)

        // 200ms después (dentro de SEEK_COOLDOWN_MS=800ms) llega el resumen adjunto
        vi.advanceTimersByTime(200)
        mocks.aniskip = { op: { startTime: 0, endTime: 90 }, recap: { startTime: 93, endTime: 150 } }
        rerender(props)
        video.currentTime = 90.2
        act(() => result.current.processTimeUpdates(90.2, 1400))
        expect(video.currentTime).toBe(150)
        expect(result.current.showAutoSkipToast).toBe("recap")
    })

    it("en maratón salta OP + hueco 3s + Title Card + Resumen en un único salto sin detenerse", () => {
        usePlayerStore.setState({ marathonMode: true })
        const chapters: Chapter[] = [
            { name: "Opening", startTime: 0, endTime: 90 },
            { name: "Title Card", startTime: 93, endTime: 98 },
            { name: "Resumen", startTime: 98, endTime: 150 },
        ]
        const { result, video } = setup(
            { chapters },
            { op: { startTime: 0, endTime: 90 }, recap: { startTime: 98, endTime: 150 } },
        )
        video.currentTime = 10
        act(() => result.current.processTimeUpdates(10, 1400))
        expect(video.currentTime).toBe(150)
        expect(result.current.showAutoSkipToast).toBe("intro-recap")

        // Al seguir reproduciendo tras el salto no vuelve a disparar ni mostrar otro botón
        vi.advanceTimersByTime(1000)
        video.currentTime = 150.5
        act(() => result.current.processTimeUpdates(150.5, 1400))
        expect(video.currentTime).toBe(150.5)
        expect(result.current.skipMode).toBeNull()
    })

    it("encadena Resumen -> OP tardío dentro del cooldown (<800ms) y detrás de la cortina en tryEagerStartSkip", () => {
        usePlayerStore.setState({ marathonMode: true })
        const a = setup({}, { recap: { startTime: 0, endTime: 40 } })
        a.video.currentTime = 5
        act(() => a.result.current.processTimeUpdates(5, 1400))
        expect(a.video.currentTime).toBe(40)

        // 200ms después llega el OP [45..135] dentro de la ventana unificada
        vi.advanceTimersByTime(200)
        mocks.aniskip = { recap: { startTime: 0, endTime: 40 }, op: { startTime: 45, endTime: 135 } }
        a.rerender(a.props)
        a.video.currentTime = 40.2
        act(() => a.result.current.processTimeUpdates(40.2, 1400))
        expect(a.video.currentTime).toBe(135)
        expect(a.result.current.showAutoSkipToast).toBe("intro")
        a.unmount()
        useSkipTimesStore.setState({ seriesSkipTimes: {} })

        // Detrás de la cortina negra cuando el inicio automático ya aterrizó al fin del resumen
        const b = setup({}, { recap: { startTime: 0, endTime: 40 } })
        b.video.currentTime = 40
        act(() => b.result.current.processTimeUpdates(40, 1400))
        mocks.aniskip = { recap: { startTime: 0, endTime: 40 }, op: { startTime: 45, endTime: 135 } }
        b.rerender(b.props)

        let skipped = false
        act(() => { skipped = b.result.current.tryEagerStartSkip() })
        expect(skipped).toBe(true)
        expect(b.video.currentTime).toBe(135)
        expect(b.result.current.showAutoSkipToast).toBe("intro-recap")
    })

    it("handleSetAutoSkipIntro(true) en mitad del OP encadena inmediatamente un resumen tardío (<800ms)", () => {
        const { result, video, rerender, props } = setup(
            {},
            { op: { startTime: 0, endTime: 90 } },
        )
        video.currentTime = 20
        act(() => result.current.handleSetAutoSkipIntro(true))
        expect(video.currentTime).toBe(90)

        vi.advanceTimersByTime(200)
        mocks.aniskip = { op: { startTime: 0, endTime: 90 }, recap: { startTime: 93, endTime: 150 } }
        rerender({ ...props, autoSkipIntroPref: true })
        video.currentTime = 90.2
        act(() => result.current.processTimeUpdates(90.2, 1400))
        expect(video.currentTime).toBe(150)
        expect(result.current.showAutoSkipToast).toBe("recap")
    })

    it("en maratón avanza al siguiente episodio al entrar en un adelanto terminal en lugar de pausar en EOF", () => {
        usePlayerStore.setState({ marathonMode: true })
        const onBeforeDirectAdvance = vi.fn()
        const { result, video, onNextEpisode } = setup({
            onBeforeDirectAdvance,
            chapters: [{ name: "Adelanto", startTime: 1370, endTime: 1400 }],
        })
        video.currentTime = 1375
        act(() => result.current.processTimeUpdates(1375, 1400))
        expect(onNextEpisode).toHaveBeenCalledOnce()
        expect(onBeforeDirectAdvance).toHaveBeenCalledWith({ completed: true })
        expect(video.currentTime).toBe(1375)
    })

    it("handleSetMarathonMode(true) dentro de un preview avanza si termina el episodio y hace seek si queda contenido", () => {
        const a = setup({
            chapters: [{ name: "Adelanto", startTime: 1370, endTime: 1400 }],
        })
        a.video.currentTime = 1380
        act(() => a.result.current.handleSetMarathonMode(true))
        expect(a.onNextEpisode).toHaveBeenCalledOnce()
        a.unmount()

        usePlayerStore.setState({ marathonMode: false })
        const b = setup({
            chapters: [{ name: "Adelanto", startTime: 1300, endTime: 1340 }],
        })
        b.video.currentTime = 1310
        act(() => b.result.current.handleSetMarathonMode(true))
        expect(b.onNextEpisode).not.toHaveBeenCalled()
        expect(b.video.currentTime).toBe(1340)
        expect(b.result.current.showAutoSkipToast).toBe("segment")
    })

    it("isInitialProgressPending bloquea tanto el auto-skip de ED (sección 6) como el avance al final en maratón (sección 9)", () => {
        usePlayerStore.setState({ marathonMode: true })
        const { result, video, onNextEpisode } = setup(
            { isInitialProgressPending: true },
            { ed: { startTime: 1300, endTime: 1390 } },
        )
        video.currentTime = 1310
        act(() => result.current.processTimeUpdates(1310, 1400))
        expect(onNextEpisode).not.toHaveBeenCalled()
        expect(video.currentTime).toBe(1310)

        video.currentTime = 1398
        act(() => result.current.processTimeUpdates(1398, 1400))
        expect(onNextEpisode).not.toHaveBeenCalled()
    })
})
