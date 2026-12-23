import { QueryClient } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import {
    ENTRY_PRELOAD_STALE_TIME,
    MAX_QUEUED_PRELOADS,
    TOKEN_CAPACITY,
    TOKEN_REFILL_MS,
    preloadAnimeEntry,
    resetEntryPreloaderForTests,
} from "./entry-preloader"

const mocks = vi.hoisted(() => ({
    fetchAnimeEntry: vi.fn<(id: string | number) => Promise<unknown>>(),
    saveData: false,
}))

vi.mock("@/api/hooks/anime_entries.hooks", () => ({
    fetchAnimeEntry: (id: string | number) => mocks.fetchAnimeEntry(id),
}))

vi.mock("@/lib/network-preferences", () => ({
    isDataSavingEnabled: () => mocks.saveData,
}))

function createQueryClient() {
    return new QueryClient({
        defaultOptions: { queries: { retry: false } },
    })
}

async function flushMicrotasks() {
    for (let i = 0; i < 8; i++) {
        await Promise.resolve()
    }
}

describe("entry-preloader", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2026-12-14T12:00:00Z"))
        mocks.saveData = false
        mocks.fetchAnimeEntry.mockReset()
        mocks.fetchAnimeEntry.mockImplementation(async (id) => ({ media: { id: Number(id) } }))
        resetEntryPreloaderForTests()
    })

    afterEach(() => {
        resetEntryPreloaderForTests()
        vi.useRealTimers()
    })

    it("deduplica peticiones en vuelo y entradas recién calentadas dentro del staleTime", async () => {
        const qc = createQueryClient()
        let resolveFirst!: (val: unknown) => void
        mocks.fetchAnimeEntry.mockImplementationOnce(
            () => new Promise((resolve) => { resolveFirst = resolve }),
        )

        preloadAnimeEntry(qc, 10)
        preloadAnimeEntry(qc, "10")
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(1)

        resolveFirst({ media: { id: 10 } })
        await flushMicrotasks()

        preloadAnimeEntry(qc, 10)
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(1)

        vi.advanceTimersByTime(ENTRY_PRELOAD_STALE_TIME + 1)
        preloadAnimeEntry(qc, 10)
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(2)
    })

    it("limita las precargas al token bucket y drena la cola al recargar tokens", async () => {
        const qc = createQueryClient()

        for (let i = 1; i <= TOKEN_CAPACITY + 2; i++) {
            preloadAnimeEntry(qc, i)
        }

        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(TOKEN_CAPACITY)

        await flushMicrotasks()

        await vi.advanceTimersByTimeAsync(TOKEN_REFILL_MS)
        await flushMicrotasks()
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(TOKEN_CAPACITY + 1)

        await vi.advanceTimersByTimeAsync(TOKEN_REFILL_MS)
        await flushMicrotasks()
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(TOKEN_CAPACITY + 2)
    })

    it("acota la cola a MAX_QUEUED_PRELOADS descartando las más antiguas", async () => {
        const qc = createQueryClient()

        for (let i = 1; i <= TOKEN_CAPACITY; i++) {
            preloadAnimeEntry(qc, i)
        }
        await flushMicrotasks()
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(TOKEN_CAPACITY)

        // Encolar 20 elementos adicionales; deben sobrevivir los últimos MAX_QUEUED_PRELOADS (16)
        const totalExtra = MAX_QUEUED_PRELOADS + 4
        for (let i = 1; i <= totalExtra; i++) {
            preloadAnimeEntry(qc, 100 + i)
        }

        await vi.advanceTimersByTimeAsync(TOKEN_REFILL_MS * totalExtra)
        await flushMicrotasks()

        const calledIds = mocks.fetchAnimeEntry.mock.calls.map(([id]) => String(id))
        expect(calledIds).toHaveLength(TOKEN_CAPACITY + MAX_QUEUED_PRELOADS)
        expect(calledIds).not.toContain("101")
        expect(calledIds).not.toContain("104")
        expect(calledIds).toContain("105")
        expect(calledIds).toContain(String(100 + totalExtra))
    })

    it("permite saltar el presupuesto con bypassBudget: true", async () => {
        const qc = createQueryClient()

        for (let i = 1; i <= TOKEN_CAPACITY; i++) {
            preloadAnimeEntry(qc, i)
        }
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(TOKEN_CAPACITY)

        preloadAnimeEntry(qc, 999, { bypassBudget: true })
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(TOKEN_CAPACITY + 1)
        expect(mocks.fetchAnimeEntry).toHaveBeenLastCalledWith("999")
    })

    it("bloquea precargas especulativas cuando Save-Data está activo, pero respeta bypassBudget", async () => {
        const qc = createQueryClient()
        mocks.saveData = true

        preloadAnimeEntry(qc, 42)
        expect(mocks.fetchAnimeEntry).not.toHaveBeenCalled()

        preloadAnimeEntry(qc, 43, { bypassBudget: true })
        await flushMicrotasks()
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledTimes(1)
        expect(mocks.fetchAnimeEntry).toHaveBeenCalledWith("43")
        expect(qc.getQueryData([API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key, "43"])).toEqual({
            media: { id: 43 },
        })
    })
})
