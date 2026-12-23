import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
    SERIES_POSTER_ART,
    SERIES_POSTER_WIDTHS,
    getLocalPosterSrcSet,
    getSeriesPosterArt,
} from "./series-posters"

const publicPath = (src: string) => resolve(__dirname, "../../../public", src.replace(/^\//, ""))

describe("series-posters registry", () => {
    it.each(Object.entries(SERIES_POSTER_ART))("%s: existen los 3 cortes WebP locales (256w, 512w, 1000w)", (era, art) => {
        expect(existsSync(publicPath(art.src))).toBe(true)
        expect(existsSync(publicPath(art.highRes))).toBe(true)
        for (const w of SERIES_POSTER_WIDTHS) {
            expect(existsSync(publicPath(`/posters/${w}/${era}.webp`))).toBe(true)
        }
    })

    it("resuelve por EraId, seriesId y TMDB ID con y sin offset", () => {
        expect(getSeriesPosterArt("db")).toBe(SERIES_POSTER_ART.db)
        expect(getSeriesPosterArt("DBZ")).toBe(SERIES_POSTER_ART.dbz)
        expect(getSeriesPosterArt("dragon_ball_gt")).toBe(SERIES_POSTER_ART.dbgt)
        expect(getSeriesPosterArt(61709)).toBe(SERIES_POSTER_ART.dbkai)
        expect(getSeriesPosterArt(42705)).toBe(SERIES_POSTER_ART.dbkai)
        expect(getSeriesPosterArt(1_062_715)).toBe(SERIES_POSTER_ART.dbs)
        expect(getSeriesPosterArt(236994)).toBe(SERIES_POSTER_ART.dbdaima)
    })

    it("devuelve null para películas o IDs desconocidos", () => {
        expect(getSeriesPosterArt(503314)).toBeNull()
        expect(getSeriesPosterArt("")).toBeNull()
        expect(getSeriesPosterArt(null)).toBeNull()
        expect(getSeriesPosterArt(undefined)).toBeNull()
    })

    it("genera srcSet solo para rutas locales /posters/<w>/<era>.webp", () => {
        expect(getLocalPosterSrcSet("/posters/512/dbz.webp")).toBe(
            "/posters/256/dbz.webp 256w, /posters/512/dbz.webp 512w, /posters/1000/dbz.webp 1000w",
        )
        expect(getLocalPosterSrcSet("/posters/1000/dbkai.webp")).toBe(SERIES_POSTER_ART.dbkai.srcSet)
        expect(getLocalPosterSrcSet("https://image.tmdb.org/t/p/w500/x.jpg")).toBeUndefined()
        expect(getLocalPosterSrcSet("/sagas/saiyajin.webp")).toBeUndefined()
        expect(getLocalPosterSrcSet(null)).toBeUndefined()
    })
})
