import { afterEach, describe, expect, it } from "vitest"
import { useSkipTimesStore } from "./skip-times-store"

const STORAGE_KEY = "kamehouse-skip-times"

afterEach(() => {
    useSkipTimesStore.setState(useSkipTimesStore.getInitialState(), true)
    localStorage.removeItem(STORAGE_KEY)
})

describe("useSkipTimesStore", () => {
    it("purga seriesSkipTimes envenenados al migrar de v3/v4 a v5 (DBS opEnd=0.03, DBZ 1381.87..1479.87, DB opEnd=273)", async () => {
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
                version: 4,
                state: {
                    seriesSkipTimes: {
                        "30694": { opStart: 0, opEnd: 0.03 },
                        "223": { opStart: 183, opEnd: 273 },
                        "813": { opStart: 0, opEnd: 176.68, edOffset: 1381.87, edEnd: 1479.87, edDuration: 1480.42 },
                    },
                },
            }),
        )

        await useSkipTimesStore.persist.rehydrate()

        expect(useSkipTimesStore.persist.getOptions().version).toBe(5)
        expect(useSkipTimesStore.getState().seriesSkipTimes).toEqual({})
    })

    it("purga también versiones anteriores (< 5) y conserva entradas válidas en v5", async () => {
        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
                version: 3,
                state: {
                    seriesSkipTimes: {
                        "223": { opStart: 258, opEnd: 324 },
                    },
                },
            }),
        )

        await useSkipTimesStore.persist.rehydrate()
        expect(useSkipTimesStore.getState().seriesSkipTimes).toEqual({})

        localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
                version: 5,
                state: {
                    seriesSkipTimes: {
                        "223": { opStart: 0, opEnd: 108 },
                    },
                },
            }),
        )

        await useSkipTimesStore.persist.rehydrate()
        expect(useSkipTimesStore.getState().seriesSkipTimes).toEqual({
            "223": { opStart: 0, opEnd: 108 },
        })
    })

    it("persiste entradas válidas e ignora OPs inválidos (< 15s o tardíos) en saveSeriesSkipTimes", () => {
        useSkipTimesStore.getState().saveSeriesSkipTimes(30694, 0, 0.03)
        expect(useSkipTimesStore.getState().seriesSkipTimes["30694"]).toBeUndefined()

        useSkipTimesStore.getState().saveSeriesSkipTimes(30694, 0, 0.03, 1280, 1340, 1372)
        expect(useSkipTimesStore.getState().seriesSkipTimes["30694"]).toEqual({
            edOffset: 1280,
            edEnd: 1340,
            edDuration: 1372,
        })

        useSkipTimesStore.getState().saveSeriesSkipTimes(223, 0, 108, 1352, 1449, 1479)
        expect(useSkipTimesStore.getState().seriesSkipTimes["223"]).toEqual({
            opStart: 0,
            opEnd: 108,
            edOffset: 1352,
            edEnd: 1449,
            edDuration: 1479,
        })
    })
})
