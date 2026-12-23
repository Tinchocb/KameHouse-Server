import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { normalizeInterval, aniskipQueryKeys, aniSkipResponseSchema, resolveAniSkipLookup, getAniSkipTimes } from "./aniskip.hooks"

const queryMock = vi.hoisted(() => ({ fn: vi.fn() }))
vi.mock("@/api/client/requests", () => ({ buildApiQuery: queryMock.fn }))

describe("aniskipQueryKeys", () => {
    it("should generate base key correctly", () => {
        expect(aniskipQueryKeys.all).toEqual(["aniskip"])
    })

    it("should generate query key with parameters normalized", () => {
        expect(aniskipQueryKeys.times(123, 456, 1)).toEqual(["aniskip", 123, 456, 1, "recap"])
        expect(aniskipQueryKeys.times(undefined, 456, 1)).toEqual(["aniskip", null, 456, 1, "recap"])
        expect(aniskipQueryKeys.times(123, null, 2)).toEqual(["aniskip", 123, null, 2, "recap"])
    })
})

describe("normalizeInterval", () => {
    it("should not normalize if anchor is start", () => {
        const interval = { startTime: 10, endTime: 100 }
        const result = normalizeInterval(interval, 1400, 1420, "start")
        expect(result).toEqual(interval)
    })

    it("should not normalize sub-second duration differences (metadata jitter)", () => {
        const interval = { startTime: 1300, endTime: 1390 }
        const result = normalizeInterval(interval, 1400, 1400.4, "end")
        expect(result).toEqual(interval)
    })

    it("should re-anchor ED for a 1s duration difference", () => {
        // A 1-2s cut difference used to be tolerated and left the tail of the
        // outro visible after a skip; now anything >= 0.5s re-anchors to the end.
        const interval = { startTime: 1300, endTime: 1390 }
        const result = normalizeInterval(interval, 1400, 1401, "end")
        expect(result).toEqual({ startTime: 1301, endTime: 1391 })
    })

    it("should adjust ED correctly when local file is longer", () => {
        // Source is 1400s. ED starts at 1300s (100s from end) and ends at 1390s (10s from end).
        // Local is 1420s. ED should start at 1320s and end at 1410s.
        const interval = { startTime: 1300, endTime: 1390 }
        const result = normalizeInterval(interval, 1400, 1420, "end")
        expect(result).toEqual({ startTime: 1320, endTime: 1410 })
    })

    it("should adjust ED correctly when local file is shorter", () => {
        // Source is 1400s. ED starts at 1300s (100s from end) and ends at 1390s (10s from end).
        // Local is 1380s. ED should start at 1280s and end at 1370s.
        const interval = { startTime: 1300, endTime: 1390 }
        const result = normalizeInterval(interval, 1400, 1380, "end")
        expect(result).toEqual({ startTime: 1280, endTime: 1370 })
    })

    it("should clamp ED to local duration if it exceeds it", () => {
        // Source is 1400s. ED starts at 1390 (10s from end) and ends at 1410 (exceeds source, -10s from end).
        // Local is 1420s.
        const interval = { startTime: 1390, endTime: 1410 }
        const result = normalizeInterval(interval, 1400, 1420, "end")
        // Start is 1420 - 10 = 1410. End is 1420 - (-10) = 1430 -> clamp to 1420.
        expect(result).toEqual({ startTime: 1410, endTime: 1420 })
    })

    it("should not normalize if source or local duration is missing/0", () => {
        const interval = { startTime: 1300, endTime: 1390 }
        expect(normalizeInterval(interval, 0, 1400, "end")).toEqual(interval)
        expect(normalizeInterval(interval, 1400, 0, "end")).toEqual(interval)
    })
})

describe("aniSkipResponseSchema", () => {
    it("should accept a valid response", () => {
        const res = {
            found: true,
            results: [{ interval: { startTime: 0, endTime: 85 }, skipType: "op", episodeLength: 1400, votes: 5 }],
            statusCode: 200,
        }
        expect(aniSkipResponseSchema.safeParse(res).success).toBe(true)
    })

    it("should tolerate unknown skip types (filtered later)", () => {
        const res = {
            found: true,
            results: [{ interval: { startTime: 0, endTime: 30 }, skipType: "preview", episodeLength: 1400 }],
            statusCode: 200,
        }
        expect(aniSkipResponseSchema.safeParse(res).success).toBe(true)
    })

    it("should reject malformed payloads", () => {
        expect(aniSkipResponseSchema.safeParse(null).success).toBe(false)
        expect(aniSkipResponseSchema.safeParse({ found: "yes", statusCode: 200 }).success).toBe(false)
        expect(aniSkipResponseSchema.safeParse({
            found: true,
            results: [{ interval: { startTime: "0", endTime: 85 }, skipType: "op", episodeLength: 1400 }],
            statusCode: 200,
        }).success).toBe(false)
    })
})

describe("resolveAniSkipLookup", () => {
    it("divide Dragon Ball Z Kai (6033) a The Final Chapters (22777) a partir del ep 99", () => {
        expect(resolveAniSkipLookup(6033, 1)).toEqual({ malId: 6033, episodeNumber: 1 })
        expect(resolveAniSkipLookup(6033, 98)).toEqual({ malId: 6033, episodeNumber: 98 })
        expect(resolveAniSkipLookup(6033, 99)).toEqual({ malId: 22777, episodeNumber: 1 })
        expect(resolveAniSkipLookup(6033, 167)).toEqual({ malId: 22777, episodeNumber: 69 })
        expect(resolveAniSkipLookup(813, 100)).toEqual({ malId: 813, episodeNumber: 100 })
    })
})

describe("getAniSkipTimes", () => {
    beforeEach(() => {
        queryMock.fn.mockReset().mockResolvedValue(null)
    })
    afterEach(() => {
        vi.unstubAllGlobals()
    })

    function stubAniSkip(results: unknown[]) {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ found: true, statusCode: 200, results }),
        })
        vi.stubGlobal("fetch", fetchMock)
        return fetchMock
    }

    it("siempre envía episodeLength=0 y traduce Kai ep 99 a 22777/1", async () => {
        const fetchMock = stubAniSkip([
            { skipType: "ed", interval: { startTime: 1296.9, endTime: 1386.9 }, episodeLength: 1387.2 },
        ])
        const times = await getAniSkipTimes({ malId: 6033, episodeNumber: 99, episodeDuration: 1400 })
        expect(fetchMock).toHaveBeenCalledOnce()
        const url = fetchMock.mock.calls[0][0] as string
        expect(url).toContain("/v2/skip-times/22777/1?")
        expect(url).toContain("episodeLength=0")
        expect(times.ed).toEqual({ startTime: 1309.7, endTime: 1399.7 })

        const fetchNoDur = stubAniSkip([])
        await getAniSkipTimes({ malId: 56894, episodeNumber: 1 })
        expect(fetchNoDur.mock.calls[0][0]).toContain("episodeLength=0")
    })

    it("fusiona la mitad faltante de AniSkip cuando la base local tiene solo OP o solo ED", async () => {
        queryMock.fn.mockResolvedValue({
            opStart: 0,
            opEnd: 108,
            edOffset: 0,
            edEnd: 0,
            source: "fpcross",
            confidence: 0.95,
        })
        stubAniSkip([
            { skipType: "op", interval: { startTime: 5, endTime: 95 }, episodeLength: 1468 },
            { skipType: "ed", interval: { startTime: 1370, endTime: 1460 }, episodeLength: 1468 },
        ])
        const times = await getAniSkipTimes({ malId: 813, mediaId: 12971, episodeNumber: 4, episodeDuration: 1468 })
        expect(times.op).toEqual({ startTime: 0, endTime: 108 })
        expect(times.opSource).toBe("fpcross")
        expect(times.ed).toEqual({ startTime: 1370, endTime: 1460 })
        expect(times.edSource).toBe("aniskip")

        queryMock.fn.mockResolvedValueOnce({
            opStart: 0,
            opEnd: 0,
            edOffset: 1360,
            edEnd: 1450,
            source: "fpcross",
            confidence: 0.95,
        })
        const edOnly = await getAniSkipTimes({ malId: 813, mediaId: 12971, episodeNumber: 5, episodeDuration: 1468 })
        expect(edOnly.op).toEqual({ startTime: 5, endTime: 95 })
        expect(edOnly.opSource).toBe("aniskip")
        expect(edOnly.ed).toEqual({ startTime: 1360, endTime: 1450 })
        expect(edOnly.edSource).toBe("fpcross")
    })

    it("conserva edEpisodeLength cuando aún no se conoce la duración local", async () => {
        stubAniSkip([
            { skipType: "ed", interval: { startTime: 1300, endTime: 1390 }, episodeLength: 1400 },
        ])
        const times = await getAniSkipTimes({ malId: 813, episodeNumber: 10, episodeDuration: 0 })
        expect(times.edEpisodeLength).toBe(1400)
        expect(times.ed).toEqual({ startTime: 1300, endTime: 1390 })
    })

    it("no persiste ED sin normalizar cuando episodeDuration es 0, y sí persiste OP+ED+Recap con duración conocida", async () => {
        stubAniSkip([
            { skipType: "op", interval: { startTime: 0, endTime: 90 }, episodeLength: 1400 },
            { skipType: "ed", interval: { startTime: 1300, endTime: 1390 }, episodeLength: 1400 },
            { skipType: "recap", interval: { startTime: 90, endTime: 145 }, episodeLength: 1400 },
        ])
        await getAniSkipTimes({ malId: 813, mediaId: 99, episodeNumber: 10, episodeDuration: 0 })
        expect(queryMock.fn).toHaveBeenCalledTimes(1) // solo GET local, no SaveEpisodeSkipTimes

        queryMock.fn.mockClear()
        queryMock.fn.mockResolvedValueOnce(null)
        await getAniSkipTimes({ malId: 813, mediaId: 99, episodeNumber: 10, episodeDuration: 1420 })
        expect(queryMock.fn).toHaveBeenCalledTimes(2)
        expect(queryMock.fn.mock.calls[1][0].data).toMatchObject({
            opStart: 0,
            opEnd: 90,
            edOffset: 1320,
            edEnd: 1410,
            recapStart: 90,
            recapEnd: 145,
            source: "aniskip",
        })
    })

    it("re-normaliza una fila local previa de source='aniskip' cuando llega la duración real", async () => {
        queryMock.fn.mockResolvedValueOnce({
            opStart: 0,
            opEnd: 90,
            edOffset: 1300,
            edEnd: 1390,
            source: "aniskip",
            confidence: 1,
        })
        stubAniSkip([
            { skipType: "op", interval: { startTime: 0, endTime: 90 }, episodeLength: 1400 },
            { skipType: "ed", interval: { startTime: 1300, endTime: 1390 }, episodeLength: 1400 },
        ])
        const times = await getAniSkipTimes({ malId: 813, mediaId: 99, episodeNumber: 10, episodeDuration: 1420 })
        expect(times.ed).toEqual({ startTime: 1320, endTime: 1410 })
    })

    it("conserva recap/preview y etiqueta con source='aniskip' al rellenar una mitad faltante sobre subtitle/fpcross", async () => {
        queryMock.fn.mockResolvedValueOnce({
            opStart: 0,
            opEnd: 90,
            edOffset: 0,
            edEnd: 0,
            recapStart: 90,
            recapEnd: 145,
            previewStart: 1390,
            previewEnd: 1420,
            source: "subtitle",
            confidence: 0.9,
        })
        stubAniSkip([
            { skipType: "ed", interval: { startTime: 1300, endTime: 1390 }, episodeLength: 1420 },
        ])
        const times = await getAniSkipTimes({ malId: 813, mediaId: 99, episodeNumber: 11, episodeDuration: 1420 })
        expect(times.opSource).toBe("subtitle")
        expect(times.edSource).toBe("aniskip")
        expect(queryMock.fn).toHaveBeenCalledTimes(2)
        expect(queryMock.fn.mock.calls[1][0].data).toMatchObject({
            opStart: 0,
            opEnd: 90,
            edOffset: 1300,
            edEnd: 1390,
            recapStart: 90,
            recapEnd: 145,
            previewStart: 1390,
            previewEnd: 1420,
            source: "aniskip",
        })
    })

    it("no sobreescribe filas protegidas (manual/animethemes) al fusionar una mitad desde AniSkip", async () => {
        for (const protectedSource of ["manual", "animethemes"] as const) {
            queryMock.fn.mockReset()
            queryMock.fn.mockResolvedValueOnce({
                opStart: 0,
                opEnd: 90,
                edOffset: 0,
                edEnd: 0,
                source: protectedSource,
                confidence: 0.98,
            })
            stubAniSkip([
                { skipType: "ed", interval: { startTime: 1300, endTime: 1390 }, episodeLength: 1420 },
            ])
            const times = await getAniSkipTimes({ malId: 813, mediaId: 99, episodeNumber: 12, episodeDuration: 1420 })
            expect(times.opSource).toBe(protectedSource)
            expect(times.ed).toEqual({ startTime: 1300, endTime: 1390 })
            expect(times.edSource).toBe("aniskip")
            expect(queryMock.fn).toHaveBeenCalledTimes(1) // solo GET local, sin SaveEpisodeSkipTimes
        }
    })

    it("descarta EDs de AniSkip corruptos o fuera de rango antes de fusionarlos o persistirlos", async () => {
        queryMock.fn.mockResolvedValueOnce({
            opStart: 0,
            opEnd: 90,
            edOffset: 0,
            edEnd: 0,
            source: "subtitle",
            confidence: 0.9,
        })
        stubAniSkip([
            { skipType: "ed", interval: { startTime: 1006, endTime: 1133 }, episodeLength: 1479 },
        ])
        const times = await getAniSkipTimes({ malId: 813, mediaId: 99, episodeNumber: 128, episodeDuration: 1479 })
        expect(times.op).toEqual({ startTime: 0, endTime: 90 })
        expect(times.ed).toBeUndefined()
        expect(queryMock.fn).toHaveBeenCalledTimes(1) // no sobreescribe la fila local con un ED corrupto
    })

    it("no trata filas source='subtitle' con baja confianza (0.55) como trustedLocal y las degrada a heuristic", async () => {
        // Caso 1: AniSkip responde → reemplaza el dialogue_gap (0.55) incluso si tenía OP+ED+Recap
        queryMock.fn.mockResolvedValueOnce({
            opStart: 258,
            opEnd: 324,
            edOffset: 1350,
            edEnd: 1445,
            recapStart: 90,
            recapEnd: 140,
            source: "subtitle",
            confidence: 0.55,
        })
        const fetchMock = stubAniSkip([
            { skipType: "op", interval: { startTime: 0, endTime: 108 }, episodeLength: 1479 },
            { skipType: "ed", interval: { startTime: 1352, endTime: 1449 }, episodeLength: 1479 },
        ])
        const onLocalData = vi.fn()
        const merged = await getAniSkipTimes({
            malId: 223,
            mediaId: 12609,
            episodeNumber: 12,
            episodeDuration: 1479,
            onLocalData,
        })
        expect(fetchMock).toHaveBeenCalledOnce()
        expect(onLocalData).toHaveBeenCalledWith(expect.objectContaining({
            opSource: "heuristic",
            edSource: "heuristic",
            recapSource: "heuristic",
        }))
        expect(merged.op).toEqual({ startTime: 0, endTime: 108 })
        expect(merged.opSource).toBe("aniskip")
        expect(merged.ed).toEqual({ startTime: 1352, endTime: 1449 })
        expect(merged.edSource).toBe("aniskip")
        expect(queryMock.fn).toHaveBeenCalledTimes(2) // sobrescribe en DB con aniskip

        // Caso 2: AniSkip devuelve 404 → sigue degradado a heuristic (sin auto-skip ni escritura en seriesSkipTimes)
        queryMock.fn.mockReset()
        queryMock.fn.mockResolvedValueOnce({
            opStart: 0,
            opEnd: 118,
            edOffset: 0,
            edEnd: 0,
            source: "subtitle",
            confidence: 0.55,
        })
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }))
        const fallback = await getAniSkipTimes({ malId: 223, mediaId: 12609, episodeNumber: 83, episodeDuration: 1479 })
        expect(fallback.op).toEqual({ startTime: 0, endTime: 118 })
        expect(fallback.opSource).toBe("heuristic")

        // Caso 3: source='subtitle' con confianza >= 0.75 sigue siendo trustedLocal
        queryMock.fn.mockReset()
        queryMock.fn.mockResolvedValueOnce({
            opStart: 0,
            opEnd: 108,
            edOffset: 0,
            edEnd: 0,
            source: "subtitle",
            confidence: 0.75,
        })
        stubAniSkip([
            { skipType: "op", interval: { startTime: 5, endTime: 95 }, episodeLength: 1479 },
        ])
        const trusted = await getAniSkipTimes({ malId: 223, mediaId: 12609, episodeNumber: 84, episodeDuration: 1479 })
        expect(trusted.op).toEqual({ startTime: 0, endTime: 108 })
        expect(trusted.opSource).toBe("subtitle")
    })

    it("no persiste AniSkip comunitario en DB cuando los capítulos MKV embebidos ya cubren OP+ED", async () => {
        stubAniSkip([
            { skipType: "op", interval: { startTime: 4.99, endTime: 94.99 }, episodeLength: 1372 },
            { skipType: "ed", interval: { startTime: 1278, endTime: 1372 }, episodeLength: 1372 },
        ])
        const dbsChapters = [
            { name: "Intro", startTime: 0, endTime: 0.03, type: "opening" },
            { name: "OP 02", startTime: 0.03, endTime: 85.12, type: "opening" },
            { name: "ED 10", startTime: 1280.14, endTime: 1340.20, type: "ending" },
        ]
        const res = await getAniSkipTimes({
            malId: 30694,
            mediaId: 62715,
            episodeNumber: 112,
            episodeDuration: 1372.01,
            chapters: dbsChapters,
        })
        expect(res.op).toEqual({ startTime: 4.99, endTime: 94.99 })
        expect(queryMock.fn).toHaveBeenCalledTimes(1) // solo GET local, sin SaveEpisodeSkipTimes

        // Si los capítulos solo cubren OP (sin ED), sí persiste cuando la duración es conocida
        queryMock.fn.mockClear()
        queryMock.fn.mockResolvedValueOnce(null)
        await getAniSkipTimes({
            malId: 30694,
            mediaId: 62715,
            episodeNumber: 112,
            episodeDuration: 1372.01,
            chapters: [{ name: "OP 02", startTime: 0.03, endTime: 85.12, type: "opening" }],
        })
        expect(queryMock.fn).toHaveBeenCalledTimes(2)
    })

    it("no persiste OP-only de AniSkip cuando episodeDuration es 0 (precarga previa a metadatos)", async () => {
        stubAniSkip([
            { skipType: "op", interval: { startTime: 4.99, endTime: 94.99 }, episodeLength: 1372 },
        ])
        await getAniSkipTimes({ malId: 30694, mediaId: 62715, episodeNumber: 110, episodeDuration: 0 })
        expect(queryMock.fn).toHaveBeenCalledTimes(1)
    })
})
