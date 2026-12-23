import { useEffect, useState } from "react"
import { ApiError, buildApiQuery } from "@/api/client/requests"
import { DRIVE_SUBTITLES_ENDPOINTS, isDrivePath } from "./drive-subtitles"
import type { TitleCard } from "./skip-windows"

interface Options {
    /** Ruta gdrive:// del episodio. Con otra cosa (o vacío) el hook no hace nada. */
    path: string | undefined
    /** Segundo desde el que buscar: el fin del opening si se conoce; si no, 0. */
    from: number
    enabled: boolean
}

const RETRY_DELAYS_MS = [4000, 10000]
const MAX_TITLE_CARD_CACHE = 64
const TITLE_CARD_SCAN_SEC = 240

const titleCardCache = new Map<string, TitleCard>()
const inflightTitleCards = new Map<string, Promise<TitleCard | undefined>>()

function storeCachedTitleCard(key: string, card: TitleCard): void {
    if (titleCardCache.has(key)) {
        titleCardCache.delete(key)
    } else if (titleCardCache.size >= MAX_TITLE_CARD_CACHE) {
        const oldestKey = titleCardCache.keys().next().value
        if (oldestKey !== undefined) titleCardCache.delete(oldestKey)
    }
    titleCardCache.set(key, card)
}

export function clearDriveTitleCardCache(): void {
    titleCardCache.clear()
    inflightTitleCards.clear()
}

export function getCachedDriveTitleCard(path: string | undefined, from = 0): TitleCard | undefined {
    if (!isDrivePath(path)) return undefined
    const fromSec = Math.max(0, Math.floor(from))
    const exactKey = `${path}|${fromSec}`
    const exact = titleCardCache.get(exactKey)
    if (exact) return exact

    const prefix = `${path}|`
    for (const [k, card] of titleCardCache) {
        if (!k.startsWith(prefix)) continue
        const prevFrom = Number(k.slice(prefix.length))
        if (
            Number.isFinite(prevFrom) &&
            prevFrom <= fromSec &&
            card.titleStart >= fromSec &&
            card.titleStart <= fromSec + TITLE_CARD_SCAN_SEC
        ) {
            return card
        }
    }
    return undefined
}

function findInflightTitleCard(path: string, fromSec: number): Promise<TitleCard | undefined> | undefined {
    const exact = inflightTitleCards.get(`${path}|${fromSec}`)
    if (exact) return exact
    const prefix = `${path}|`
    for (const [k, req] of inflightTitleCards) {
        if (!k.startsWith(prefix)) continue
        const prevFrom = Number(k.slice(prefix.length))
        if (Number.isFinite(prevFrom) && prevFrom <= fromSec) {
            return req
        }
    }
    return undefined
}

/**
 * Deja leída en el servidor la placa del título de un episodio que todavía no se abrió (el
 * siguiente). Así, cuando empiece, la respuesta sale de lo ya leído y llega antes de que
 * el usuario toque «Saltar intro». No devuelve nada y nunca falla hacia afuera.
 * Si se conoce un punto de partida (`fromHint`, ej. fin del OP de la serie), evita leer
 * desde t=0 y saltar los cues de karaoke del opening.
 */
export function prefetchDriveTitleCard(path: string | undefined, fromHint = 0): void {
    if (!isDrivePath(path)) return
    const fromSec = Number.isFinite(fromHint) ? Math.max(0, Math.floor(fromHint)) : 0
    const key = `${path}|${fromSec}`
    if (titleCardCache.has(key) || getCachedDriveTitleCard(path, fromSec) || findInflightTitleCard(path as string, fromSec)) return

    const req = buildApiQuery<TitleCard, { path: string; from: number }>({
        endpoint: DRIVE_SUBTITLES_ENDPOINTS.titleCard,
        method: "POST",
        data: { path: path as string, from: fromSec },
    })
        .then((card) => {
            if (card) storeCachedTitleCard(key, card)
            return card
        })
        .finally(() => {
            if (inflightTitleCards.get(key) === req) {
                inflightTitleCards.delete(key)
            }
        })
    inflightTitleCards.set(key, req)
    req.catch(() => { /* es solo una precarga */ })
}

/**
 * Placa del título de un episodio de Drive, leída de sus subtítulos ASS (ver
 * drivesubs_titlecard.go). El servidor responde cuando terminó de leer el tramo, así que
 * el dato llega unos segundos después de abrir el episodio; hasta entonces es undefined.
 * Una falla pasajera se reintenta un par de veces; un archivo que no sirve (501), no.
 */
export function useDriveTitleCard({ path, from, enabled }: Options): TitleCard | undefined {
    const [result, setResult] = useState<{ key: string; card: TitleCard } | null>(null)
    const fromSec = Math.max(0, Math.floor(from))
    const active = enabled && isDrivePath(path)
    const key = `${path ?? ""}|${fromSec}`
    const cached = active ? getCachedDriveTitleCard(path, fromSec) : undefined

    useEffect(() => {
        if (!active || cached) return
        const ctrl = new AbortController()
        let timer: ReturnType<typeof setTimeout> | null = null
        let attempt = 0

        const run = async () => {
            try {
                const inflight = findInflightTitleCard(path as string, fromSec)
                if (inflight) {
                    try {
                        const sharedCard = await inflight
                        if (ctrl.signal.aborted) return
                        if (
                            sharedCard &&
                            (fromSec === 0 ||
                                (sharedCard.titleStart >= fromSec &&
                                    sharedCard.titleStart <= fromSec + TITLE_CARD_SCAN_SEC))
                        ) {
                            storeCachedTitleCard(key, sharedCard)
                            setResult({ key, card: sharedCard })
                            return
                        }
                    } catch {
                        if (ctrl.signal.aborted) return
                    }
                }
                const card = await buildApiQuery<TitleCard, { path: string; from: number }>({
                    endpoint: DRIVE_SUBTITLES_ENDPOINTS.titleCard,
                    method: "POST",
                    data: { path: path as string, from: fromSec },
                    signal: ctrl.signal,
                })
                if (card) storeCachedTitleCard(key, card)
                if (!ctrl.signal.aborted && card) setResult({ key, card })
            } catch (err) {
                if (ctrl.signal.aborted) return
                if (
                    err instanceof ApiError &&
                    (err.status === 501 ||
                        (err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429))
                ) {
                    return // definitivo
                }
                const delay = RETRY_DELAYS_MS[attempt++]
                if (delay !== undefined) timer = setTimeout(() => void run(), delay)
            }
        }
        void run()

        return () => {
            ctrl.abort()
            if (timer) clearTimeout(timer)
        }
    }, [active, cached, path, fromSec, key])

    // Solo vale la respuesta del episodio y del punto de partida actuales.
    return cached ?? (active && result?.key === key ? result.card : undefined)
}
