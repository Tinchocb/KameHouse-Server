import type { QueryClient } from "@tanstack/react-query"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { fetchAnimeEntry } from "@/api/hooks/anime_entries.hooks"
import { isDataSavingEnabled } from "@/lib/network-preferences"

export const ENTRY_PRELOAD_STALE_TIME = 60_000
export const TOKEN_CAPACITY = 8
export const TOKEN_REFILL_MS = 4000
export const MAX_QUEUED_PRELOADS = 16

type PreloadOptions = {
    bypassBudget?: boolean
}

type QueuedEntry = {
    qc: QueryClient
    id: string
}

let tokens = TOKEN_CAPACITY
let lastRefill = Date.now()
let queueTimer: number | undefined

const inFlight = new Set<string>()
const queued = new Map<string, QueuedEntry>()
const warmedAt = new Map<string, number>()

function getAnimeEntryQueryKey(id: string) {
    return [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key, id] as const
}

function clearQueuedPreloads() {
    queued.clear()

    if (queueTimer !== undefined && typeof window !== "undefined") {
        window.clearTimeout(queueTimer)
        queueTimer = undefined
    }
}

function isWarm(qc: QueryClient, id: string): boolean {
    const now = Date.now()
    const warmed = warmedAt.get(id)
    if (warmed !== undefined && now - warmed < ENTRY_PRELOAD_STALE_TIME) {
        return true
    }

    const state = qc.getQueryState(getAnimeEntryQueryKey(id))
    return Boolean(state?.dataUpdatedAt && now - state.dataUpdatedAt < ENTRY_PRELOAD_STALE_TIME)
}

function refillTokens() {
    const now = Date.now()
    const elapsed = now - lastRefill
    if (elapsed < 0) {
        lastRefill = now
        return
    }
    if (elapsed < TOKEN_REFILL_MS) return

    const refill = Math.floor(elapsed / TOKEN_REFILL_MS)
    tokens = Math.min(TOKEN_CAPACITY, tokens + refill)
    lastRefill += refill * TOKEN_REFILL_MS
}

function takeToken(): boolean {
    refillTokens()
    if (tokens <= 0) return false
    tokens -= 1
    return true
}

function scheduleQueue() {
    if (isDataSavingEnabled()) {
        clearQueuedPreloads()
        return
    }
    if (queueTimer !== undefined || queued.size === 0 || typeof window === "undefined") return

    refillTokens()
    const delay = tokens > 0 ? 0 : Math.max(100, TOKEN_REFILL_MS - (Date.now() - lastRefill))
    queueTimer = window.setTimeout(drainQueue, delay)
}

function drainQueue() {
    queueTimer = undefined
    if (isDataSavingEnabled()) {
        clearQueuedPreloads()
        return
    }

    refillTokens()

    while (tokens > 0 && queued.size > 0) {
        const next = queued.entries().next().value
        if (!next) break

        const [id, entry] = next
        queued.delete(id)

        if (inFlight.has(id) || isWarm(entry.qc, id)) continue

        tokens -= 1
        void runEntryPreload(entry.qc, id)
    }

    scheduleQueue()
}

async function runEntryPreload(qc: QueryClient, id: string, bypassBudget = false) {
    if (!bypassBudget && isDataSavingEnabled()) {
        clearQueuedPreloads()
        return
    }

    if (inFlight.has(id) || isWarm(qc, id)) return

    inFlight.add(id)

    try {
        await qc.prefetchQuery({
            queryKey: getAnimeEntryQueryKey(id),
            queryFn: () => fetchAnimeEntry(id),
            staleTime: ENTRY_PRELOAD_STALE_TIME,
        })

        const state = qc.getQueryState(getAnimeEntryQueryKey(id))
        if (state?.status === "success") {
            warmedAt.set(id, Date.now())
        }
    } catch {
        // Las precargas especulativas no propagan errores
    } finally {
        inFlight.delete(id)
        scheduleQueue()
    }
}

/**
 * Precarga una ficha AnimeEntry aplicando presupuesto por token bucket y deduplicación
 * (en vuelo, en cola y caché reciente), evitando ráfagas en grillas grandes.
 */
export function preloadAnimeEntry(
    qc: QueryClient,
    id: string | number,
    options?: PreloadOptions,
): void {
    const strId = String(id).trim()
    if (!strId) return

    const bypassBudget = Boolean(options?.bypassBudget)
    if (!bypassBudget && isDataSavingEnabled()) {
        clearQueuedPreloads()
        return
    }

    if (inFlight.has(strId) || isWarm(qc, strId)) return

    if (bypassBudget) {
        queued.delete(strId)
        void runEntryPreload(qc, strId, true)
        return
    }

    if (queued.has(strId)) return

    if (takeToken()) {
        void runEntryPreload(qc, strId, false)
        return
    }

    if (queued.size >= MAX_QUEUED_PRELOADS) {
        const oldestKey = queued.keys().next().value
        if (oldestKey !== undefined) {
            queued.delete(oldestKey)
        }
    }

    queued.set(strId, { qc, id: strId })
    scheduleQueue()
}

/** Solo para tests. */
export function resetEntryPreloaderForTests(): void {
    clearQueuedPreloads()
    inFlight.clear()
    warmedAt.clear()
    tokens = TOKEN_CAPACITY
    lastRefill = Date.now()
}
