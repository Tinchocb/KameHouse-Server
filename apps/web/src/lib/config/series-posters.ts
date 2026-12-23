import type { EraId } from "./eras"

/** Anchos generados para cada póster canónico de serie en `public/posters/`. */
export const SERIES_POSTER_WIDTHS = [256, 512, 1000] as const

export interface SeriesPosterArt {
    /** Ruta estándar (512w, nítida en tarjetas Retina y ligera para precarga). */
    src: string
    /** Ruta de alta resolución (1000w, detalle de serie / pantallas grandes). */
    highRes: string
    /** `srcSet` responsive con los 3 cortes locales (256w, 512w, 1000w). */
    srcSet: string
    widths: readonly number[]
}

const buildPosterArt = (era: EraId): SeriesPosterArt => ({
    src: `/posters/512/${era}.webp`,
    highRes: `/posters/1000/${era}.webp`,
    srcSet: SERIES_POSTER_WIDTHS.map((w) => `/posters/${w}/${era}.webp ${w}w`).join(", "),
    widths: SERIES_POSTER_WIDTHS,
})

/**
 * Registro único de pósters verticales locales (`2:3` / `1000×1426`) para las
 * 6 series canónicas de Dragon Ball, ya optimizados y en tamaños responsive.
 */
export const SERIES_POSTER_ART: Record<EraId, SeriesPosterArt> = {
    db: buildPosterArt("db"),
    dbz: buildPosterArt("dbz"),
    dbgt: buildPosterArt("dbgt"),
    dbkai: buildPosterArt("dbkai"),
    dbs: buildPosterArt("dbs"),
    dbdaima: buildPosterArt("dbdaima"),
}

const SERIES_ID_TO_ERA: Record<string, EraId> = {
    dragon_ball: "db",
    dragon_ball_z: "dbz",
    dragon_ball_gt: "dbgt",
    dragon_ball_kai: "dbkai",
    dragon_ball_super: "dbs",
    dragon_ball_daima: "dbdaima",
}

const TMDB_SERIES_TO_ERA: Record<number, EraId> = {
    12609: "db",
    12971: "dbz",
    12697: "dbgt",
    61709: "dbkai",
    42705: "dbkai",
    62715: "dbs",
    236994: "dbdaima",
}

const LOCAL_POSTER_PATH_RE = /^\/posters\/(?:256|512|1000)\/([\w-]+)\.webp$/

/**
 * Resuelve el arte de póster canónico por `EraId` (`"dbz"`), `seriesId`
 * (`"dragon_ball_z"`) o TMDB ID (con y sin offset `1_000_000`).
 */
export function getSeriesPosterArt(eraOrId: string | number | null | undefined): SeriesPosterArt | null {
    if (eraOrId == null) return null
    if (typeof eraOrId === "string") {
        const normalized = eraOrId.trim().toLowerCase()
        if (!normalized) return null
        if (normalized in SERIES_POSTER_ART) {
            return SERIES_POSTER_ART[normalized as EraId]
        }
        const fromSeriesId = SERIES_ID_TO_ERA[normalized]
        return fromSeriesId ? SERIES_POSTER_ART[fromSeriesId] : null
    }
    if (!Number.isFinite(eraOrId) || eraOrId <= 0) return null
    const id = Math.trunc(eraOrId)
    const era = TMDB_SERIES_TO_ERA[id] ?? (id >= 1_000_000 ? TMDB_SERIES_TO_ERA[id - 1_000_000] : undefined)
    return era ? SERIES_POSTER_ART[era] : null
}

/**
 * Devuelve el `srcSet` responsive para un póster local `/posters/<w>/<era>.webp`,
 * o `undefined` para cualquier otra ruta o URL externa.
 */
export function getLocalPosterSrcSet(url: string | null | undefined): string | undefined {
    if (!url) return undefined
    const match = url.match(LOCAL_POSTER_PATH_RE)
    if (!match) return undefined
    const era = match[1] as EraId
    return SERIES_POSTER_ART[era]?.srcSet
}
