import { describe, it, expect, vi, beforeEach } from "vitest"
import { renderHook, act } from "@testing-library/react"
import type React from "react"
import { useMirroredState } from "./use-mirrored-state"
import { usePlayerVideoEnded } from "./usePlayerVideoEnded"
import { usePlayerSkipWindows } from "./usePlayerSkipWindows"
import { useSkipTimesStore } from "@/lib/store"
import type { AniSkipWindows } from "./skip-windows"

const aniskip = vi.hoisted(() => ({
    data: undefined as AniSkipWindows | undefined,
    isLoading: false,
    spy: vi.fn(),
}))
vi.mock("@/api/hooks/aniskip.hooks", () => ({
    useAniSkipTimes: (opts: unknown) => {
        aniskip.spy(opts)
        return { data: aniskip.data, isLoading: aniskip.isLoading }
    },
}))

const titleCardMock = vi.hoisted(() => ({
    value: undefined as { titleStart: number; songEnd: number } | undefined,
    spy: vi.fn(),
}))
vi.mock("./useDriveTitleCard", () => ({
    useDriveTitleCard: (opts: { path?: string; from: number; enabled: boolean }) => {
        titleCardMock.spy(opts)
        return opts.enabled && opts.path ? titleCardMock.value : undefined
    },
}))

describe("useMirroredState", () => {
    it("el ref y el estado cambian en el mismo paso", () => {
        const { result } = renderHook(() => useMirroredState<number>(1))
        expect(result.current[0]).toBe(1)
        expect(result.current[2].current).toBe(1)

        act(() => result.current[1](7))
        expect(result.current[0]).toBe(7)
        expect(result.current[2].current).toBe(7)
    })

    it("el ref ya tiene el valor nuevo antes del siguiente render", () => {
        const { result } = renderHook(() => useMirroredState<string | null>(null))
        let seenInsideSetter: string | null | undefined
        act(() => {
            result.current[1]("a")
            seenInsideSetter = result.current[2].current
        })
        expect(seenInsideSetter).toBe("a")
    })

    it("el setter y el ref son estables entre renders", () => {
        const { result, rerender } = renderHook(() => useMirroredState<number>(0))
        const [, setter, ref] = result.current
        act(() => setter(1))
        rerender()
        expect(result.current[1]).toBe(setter)
        expect(result.current[2]).toBe(ref)
    })
})

describe("usePlayerVideoEnded", () => {
    function fakeVideo(ended = false) {
        const video = new EventTarget() as EventTarget & { ended: boolean }
        video.ended = ended
        return video
    }
    const refOf = (v: unknown) => ({ current: v } as React.RefObject<HTMLVideoElement | null>)

    it("arranca con el estado real del video", () => {
        const { result } = renderHook(() => usePlayerVideoEnded(refOf(fakeVideo(true))))
        expect(result.current[0]).toBe(true)
    })

    it("sigue ended, play y seeked", () => {
        const video = fakeVideo(false)
        const ref = refOf(video)
        const { result } = renderHook(() => usePlayerVideoEnded(ref))
        expect(result.current[0]).toBe(false)

        act(() => { video.dispatchEvent(new Event("ended")) })
        expect(result.current[0]).toBe(true)

        act(() => { video.dispatchEvent(new Event("play")) })
        expect(result.current[0]).toBe(false)

        act(() => { video.dispatchEvent(new Event("ended")) })
        video.ended = true
        act(() => { video.dispatchEvent(new Event("seeked")) })
        expect(result.current[0]).toBe(true)

        video.ended = false
        act(() => { video.dispatchEvent(new Event("seeked")) })
        expect(result.current[0]).toBe(false)
    })

    it("expone el setter para el reinicio por cambio de episodio", () => {
        const ref = refOf(fakeVideo(true))
        const { result } = renderHook(() => usePlayerVideoEnded(ref))
        expect(result.current[0]).toBe(true)
        act(() => result.current[1](false))
        expect(result.current[0]).toBe(false)
    })

    it("deja de escuchar al desmontar", () => {
        const video = fakeVideo(false)
        const spy = vi.spyOn(video, "removeEventListener")
        const { unmount } = renderHook(() => usePlayerVideoEnded(refOf(video)))
        unmount()
        expect(spy.mock.calls.map(c => c[0]).sort()).toEqual(["ended", "play", "seeked"])
    })

    it("sin video no hace nada", () => {
        const { result } = renderHook(() => usePlayerVideoEnded(refOf(null)))
        expect(result.current[0]).toBe(false)
    })
})

describe("usePlayerSkipWindows", () => {
    beforeEach(() => {
        aniskip.data = undefined
        aniskip.isLoading = false
        aniskip.spy.mockClear()
        titleCardMock.value = undefined
        titleCardMock.spy.mockClear()
        useSkipTimesStore.setState({ seriesSkipTimes: {} })
    })

    it("resuelve intro y outro desde AniSkip", () => {
        aniskip.data = { op: { startTime: 10, endTime: 100 }, ed: { startTime: 1300, endTime: 1390 } }
        const { result } = renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 3, duration: 1400, chapters: [] }))
        expect(result.current.skipTimesOp).toEqual({ startTime: 10, endTime: 100, source: "aniskip" })
        expect(result.current.skipTimesEd).toEqual({ startTime: 1300, endTime: 1390, source: "aniskip" })
    })

    it("aprende lo resuelto y lo guarda para la serie", () => {
        aniskip.data = { op: { startTime: 10, endTime: 100 }, ed: { startTime: 1300, endTime: 1390 } }
        renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 3, duration: 1400, chapters: [] }))
        expect(useSkipTimesStore.getState().seriesSkipTimes["5"]).toEqual({ opStart: 10, opEnd: 100, edOffset: 1300, edEnd: 1390, edDuration: 1400 })
    })

    it("un episodio sin datos usa lo aprendido de la serie", () => {
        useSkipTimesStore.setState({ seriesSkipTimes: { "5": { opStart: 12, opEnd: 98, edOffset: 1310, edEnd: 1395 } } })
        const { result } = renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 4, duration: 1400, chapters: [] }))
        expect(result.current.skipTimesOp).toEqual({ startTime: 12, endTime: 98, source: "propagated" })
        expect(result.current.skipTimesEd).toEqual({ startTime: 1310, endTime: 1395, source: "propagated" })
    })

    it("re-ancla el ED propagado cuando el siguiente episodio tiene distinta duración", () => {
        aniskip.data = { op: { startTime: 0, endTime: 90 }, ed: { startTime: 1300, endTime: 1400 } }
        renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 3, duration: 1400, chapters: [] }))
        aniskip.data = undefined
        const { result } = renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 4, duration: 1430, chapters: [] }))
        expect(result.current.skipTimesEd).toEqual({ startTime: 1330, endTime: 1430, source: "propagated" })
    })

    it("no guarda nada sin duración ni sin identificador de serie", () => {
        aniskip.data = { op: { startTime: 10, endTime: 100 }, ed: { startTime: 1300, endTime: 1390 } }
        renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 3, duration: 0, chapters: [] }))
        renderHook(() => usePlayerSkipWindows({ episodeNumber: 3, duration: 1400, chapters: [] }))
        expect(useSkipTimesStore.getState().seriesSkipTimes).toEqual({})
    })

    it("usa mediaId como clave cuando no hay malId", () => {
        aniskip.data = { op: { startTime: 10, endTime: 100 }, ed: { startTime: 1300, endTime: 1390 } }
        renderHook(() => usePlayerSkipWindows({ mediaId: 77, episodeNumber: 1, duration: 1400, chapters: [] }))
        expect(useSkipTimesStore.getState().seriesSkipTimes["77"]).toBeDefined()
    })

    it("no reescribe la caché si no cambió nada", () => {
        aniskip.data = { op: { startTime: 10, endTime: 100 }, ed: { startTime: 1300, endTime: 1390 } }
        let writes = 0
        const unsubscribe = useSkipTimesStore.subscribe(state => state.seriesSkipTimes, () => { writes++ })
        const { rerender } = renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 3, duration: 1400, chapters: [] }))
        rerender()
        rerender()
        unsubscribe()
        expect(writes).toBe(1)
        expect(useSkipTimesStore.getState().seriesSkipTimes["5"]).toEqual({ opStart: 10, opEnd: 100, edOffset: 1300, edEnd: 1390, edDuration: 1400 })
    })

    it("guarda episodios con solo OP (ej. Daima ep 1) para que los herede el episodio 2", () => {
        aniskip.data = { op: { startTime: 15.8, endTime: 105.8 }, opSource: "aniskip" }
        renderHook(() => usePlayerSkipWindows({ malId: 56894, episodeNumber: 1, duration: 1430, chapters: [] }))
        expect(useSkipTimesStore.getState().seriesSkipTimes["56894"]).toEqual({ opStart: 15.8, opEnd: 105.8 })

        aniskip.data = undefined
        const { result } = renderHook(() => usePlayerSkipWindows({ malId: 56894, episodeNumber: 2, duration: 1430, chapters: [] }))
        expect(result.current.skipTimesOp).toEqual({ startTime: 15.8, opEnd: undefined, endTime: 105.8, source: "propagated" })
    })

    it("no guarda ventanas con source='heuristic' en la caché de la serie", () => {
        aniskip.data = {
            op: { startTime: 0, endTime: 90 },
            opSource: "heuristic",
            ed: { startTime: 1300, endTime: 1390 },
            edSource: "heuristic",
        }
        renderHook(() => usePlayerSkipWindows({ malId: 5, episodeNumber: 3, duration: 1400, chapters: [] }))
        expect(useSkipTimesStore.getState().seriesSkipTimes).toEqual({})
    })

    it("no envenena seriesSkipTimes con un ED no manual corrupto (ej. DBZ E128) y rechaza caché previa envenenada", () => {
        aniskip.data = {
            op: { startTime: 0, endTime: 108 },
            opSource: "subtitle",
            ed: { startTime: 1006.3, endTime: 1133.8 },
            edSource: "subtitle",
        }
        const { result } = renderHook(() => usePlayerSkipWindows({ malId: 813, episodeNumber: 128, duration: 1479, chapters: [] }))
        expect(result.current.skipTimesOp).toEqual({ startTime: 0, endTime: 108, source: "subtitle" })
        expect(result.current.skipTimesEd).toBeUndefined()
        expect(useSkipTimesStore.getState().seriesSkipTimes["813"]).toEqual({ opStart: 0, opEnd: 108 })

        // Incluso si existiera una caché previa envenenada en localStorage, no debe propagarse
        aniskip.data = undefined
        act(() => {
            useSkipTimesStore.setState({
                seriesSkipTimes: {
                    "813": { opStart: 0, opEnd: 108, edOffset: 1006.3, edEnd: 1133.8, edDuration: 1479 },
                },
            })
        })
        const { result: nextEp } = renderHook(() => usePlayerSkipWindows({ malId: 813, episodeNumber: 129, duration: 1479, chapters: [] }))
        expect(nextEp.current.skipTimesOp).toEqual({ startTime: 0, endTime: 108, source: "propagated" })
        expect(nextEp.current.skipTimesEd).toBeUndefined()
    })

    it("rechaza caché OP envenenada (opEnd=273) y no persiste OPs tardíos mid-episode en seriesSkipTimes", () => {
        act(() => {
            useSkipTimesStore.setState({
                seriesSkipTimes: {
                    "223": { opStart: 183, opEnd: 273 },
                },
            })
        })
        const { result: ep83, unmount } = renderHook(() => usePlayerSkipWindows({ malId: 223, episodeNumber: 83, duration: 1479, chapters: [] }))
        expect(ep83.current.skipTimesOp).toBeUndefined()
        unmount()

        act(() => {
            useSkipTimesStore.setState({ seriesSkipTimes: {} })
        })
        aniskip.data = {
            op: { startTime: 258, endTime: 324 },
            opSource: "subtitle",
        }
        const { result: ep12 } = renderHook(() => usePlayerSkipWindows({ malId: 223, episodeNumber: 12, duration: 1479, chapters: [] }))
        expect(ep12.current.skipTimesOp).toBeUndefined()
        expect(useSkipTimesStore.getState().seriesSkipTimes["223"]).toBeUndefined()
    })

    it("no dispara useDriveTitleCard antes de cargar capítulos/duración y consulta en op.endTime - 2 al conocer el OP real", () => {
        const drivePath = "gdrive://abc/DBS/E110.mkv"
        aniskip.data = { op: { startTime: 4.99, endTime: 94.99 }, opSource: "aniskip" }

        // Antes de cargar metadatos (duration=0, chapters=[]): no dispara title-card prematuro
        const { rerender } = renderHook(
            (p: { duration: number; chapters: Array<{ name: string; startTime: number; endTime: number; type?: string }> }) =>
                usePlayerSkipWindows({ malId: 30694, episodeNumber: 110, drivePath, duration: p.duration, chapters: p.chapters }),
            { initialProps: { duration: 0, chapters: [] as Array<{ name: string; startTime: number; endTime: number; type?: string }> } },
        )
        expect(titleCardMock.spy).toHaveBeenLastCalledWith({
            path: drivePath,
            from: 92,
            enabled: false,
        })

        // Llegan los capítulos BD de DBS E110 (incluyendo stub/contenedor): OP 02 = 0..84.62 gana a AniSkip -> from = 82
        const dbsE110Chapters = [
            { name: "Intro", startTime: 0, endTime: 1371.51, type: "opening" },
            { name: "OP 02", startTime: 0, endTime: 84.62, type: "opening" },
            { name: "ED 10", startTime: 1279.64, endTime: 1339.70, type: "ending" },
        ]
        rerender({ duration: 1371.51, chapters: dbsE110Chapters })
        expect(titleCardMock.spy).toHaveBeenLastCalledWith({
            path: drivePath,
            from: 82,
            enabled: true,
        })
        expect(aniskip.spy).toHaveBeenLastCalledWith(expect.objectContaining({ chapters: dbsE110Chapters }))
    })

    it("con stub de 30ms en DBS E111 no dispara title-card en from=0 mientras AniSkip carga y usa OP 02 (85.12 -> from=83)", () => {
        const drivePath = "gdrive://abc/DBS/E111.mkv"
        aniskip.isLoading = true

        // Solo stub degenerado de 30ms: OP sigue inválido -> no habilita title-card mientras AniSkip carga
        const { rerender } = renderHook(
            (p: { chapters: Array<{ name: string; startTime: number; endTime: number; type?: string }> }) =>
                usePlayerSkipWindows({ malId: 30694, episodeNumber: 111, drivePath, duration: 1372.01, chapters: p.chapters }),
            { initialProps: { chapters: [{ name: "Intro", startTime: 0, endTime: 0.03, type: "opening" }] } },
        )
        expect(titleCardMock.spy).toHaveBeenLastCalledWith({
            path: drivePath,
            from: 0,
            enabled: false,
        })

        // Con el capítulo real OP 02 (0.03..85.12), habilita title-card en floor(85.12) - 2 = 83
        rerender({
            chapters: [
                { name: "Intro", startTime: 0, endTime: 0.03, type: "opening" },
                { name: "OP 02", startTime: 0.03, endTime: 85.12, type: "opening" },
            ],
        })
        expect(titleCardMock.spy).toHaveBeenLastCalledWith({
            path: drivePath,
            from: 83,
            enabled: true,
        })
    })
})
