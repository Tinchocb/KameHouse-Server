import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { getAniSkipTimes } from "./aniskip.hooks"

const mocks = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock("@/api/client/requests", () => ({ buildApiQuery: mocks.query }))

describe("AniSkip recap", () => {
    beforeEach(() => mocks.query.mockReset().mockResolvedValue(null))
    afterEach(() => vi.unstubAllGlobals())

    function respond(results: unknown[]) {
        const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ found: true, statusCode: 200, results }) })
        vi.stubGlobal("fetch", fetch)
        return fetch
    }

    const recap = { skipType: "recap", interval: { startTime: 0, endTime: 45 }, episodeLength: 1400 }
    const params = { malId: 5, episodeNumber: 1, episodeDuration: 1400 }

    it("solicita el recap y admite episodios que solo tienen resumen", async () => {
        const fetch = respond([recap])
        const times = await getAniSkipTimes(params)
        expect(fetch.mock.calls[0][0]).toContain("types[]=recap")
        expect(times.recap).toEqual(recap.interval)
        expect(times.hasSkipTimes).toBe(true)
    })

    it("consulta el resumen aunque haya OP local fiable y conserva ese OP", async () => {
        mocks.query.mockResolvedValue({ opStart: 45, opEnd: 135, edOffset: 0, source: "manual", confidence: 1 })
        respond([recap, { skipType: "op", interval: { startTime: 0, endTime: 85 }, episodeLength: 1400 }])
        const times = await getAniSkipTimes(params)
        expect(times.recap).toEqual(recap.interval)
        expect(times.op).toEqual({ startTime: 45, endTime: 135 })
        expect(times.opSource).toBe("manual")
    })

    it("conserva los tiempos locales si AniSkip falla", async () => {
        mocks.query.mockResolvedValue({ opStart: 45, opEnd: 135, edOffset: 0, source: "manual", confidence: 1 })
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")))
        const times = await getAniSkipTimes(params)
        expect(times.op).toEqual({ startTime: 45, endTime: 135 })
        expect(times.recap).toBeUndefined()
    })

    it("descarta resúmenes invertidos, negativos o fuera del archivo", async () => {
        respond([
            { ...recap, interval: { startTime: 45, endTime: 0 } },
            { ...recap, interval: { startTime: -1, endTime: 45 } },
            { ...recap, interval: { startTime: 0, endTime: 1500 } },
        ])
        expect((await getAniSkipTimes(params)).recap).toBeUndefined()
    })

    it("recupera recap y preview locales detectados desde subtítulos", async () => {
        mocks.query.mockResolvedValue({
            opStart: 0,
            opEnd: 90,
            edOffset: 1300,
            edEnd: 1390,
            recapStart: 90,
            recapEnd: 145,
            previewStart: 1390,
            previewEnd: 1420,
            source: "subtitle",
            confidence: 0.9,
        })
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }))
        const times = await getAniSkipTimes(params)
        expect(times.recap).toEqual({ startTime: 90, endTime: 145 })
        expect(times.recapSource).toBe("subtitle")
        expect(times.preview).toEqual({ startTime: 1390, endTime: 1420 })
        expect(times.previewSource).toBe("subtitle")
    })

    it("notifica onLocalData antes de que resuelva AniSkip remoto y evita fetch cuando local confiable tiene OP+ED+Recap", async () => {
        mocks.query.mockResolvedValue({
            opStart: 0,
            opEnd: 90,
            edOffset: 0,
            edEnd: 0,
            recapStart: 90,
            recapEnd: 145,
            source: "subtitle",
            confidence: 0.9,
        })
        let resolveFetch!: (value: unknown) => void
        const remotePromise = new Promise((resolve) => {
            resolveFetch = resolve
        })
        const fetchMock = vi.fn().mockReturnValue(remotePromise)
        vi.stubGlobal("fetch", fetchMock)

        const onLocalData = vi.fn()
        const pending = getAniSkipTimes({ ...params, onLocalData })
        await vi.waitFor(() => {
            expect(onLocalData).toHaveBeenCalledOnce()
        })
        expect(onLocalData.mock.calls[0][0]).toMatchObject({
            op: { startTime: 0, endTime: 90 },
            recap: { startTime: 90, endTime: 145 },
        })
        resolveFetch({
            ok: true,
            status: 200,
            json: async () => ({
                found: true,
                statusCode: 200,
                results: [{ skipType: "ed", interval: { startTime: 1300, endTime: 1390 }, episodeLength: 1400 }],
            }),
        })
        const resolved = await pending
        expect(resolved.ed).toEqual({ startTime: 1300, endTime: 1390 })

        // Con OP + ED + Recap locales fiables, no debe consultar la API externa
        mocks.query.mockResolvedValue({
            opStart: 0,
            opEnd: 90,
            edOffset: 1300,
            edEnd: 1390,
            recapStart: 90,
            recapEnd: 145,
            source: "subtitle",
            confidence: 0.9,
        })
        const fetchSkipped = vi.fn()
        vi.stubGlobal("fetch", fetchSkipped)
        const onLocalComplete = vi.fn()
        const complete = await getAniSkipTimes({ ...params, onLocalData: onLocalComplete })
        expect(fetchSkipped).not.toHaveBeenCalled()
        expect(onLocalComplete).toHaveBeenCalledOnce()
        expect(complete.recap).toEqual({ startTime: 90, endTime: 145 })
    })
})
