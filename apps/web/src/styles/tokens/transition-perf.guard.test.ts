import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep } from "node:path"
import { describe, expect, it } from "vitest"

const SRC = join(__dirname, "..", "..")
const CODE_FILE = /\.(ts|tsx|js|jsx|css)$/
const TEST_FILE = /\.(test|spec)\.[jt]sx?$/

function archivosDeCodigo(dir: string): string[] {
    return readdirSync(dir).flatMap((nombre) => {
        const ruta = join(dir, nombre)
        if (statSync(ruta).isDirectory()) return archivosDeCodigo(ruta)
        return CODE_FILE.test(nombre) && !TEST_FILE.test(nombre) ? [ruta] : []
    })
}

function sinComentarios(fuente: string): string {
    return fuente.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1")
}

describe("contratos de rendimiento y consistencia de transiciones", () => {
    it("cero usos de transition-all o transition: all fuera de comentarios", () => {
        const culpables: string[] = []
        for (const ruta of archivosDeCodigo(SRC)) {
            const texto = sinComentarios(readFileSync(ruta, "utf8"))
            if (/\btransition-all\b|transition\s*:\s*all\b/.test(texto)) {
                culpables.push(relative(SRC, ruta).split(sep).join("/"))
            }
        }
        expect(culpables).toEqual([])
    })

    it("FloatingPillNav: navLayoutKey no incluye activePath ni globalQueueOpen", () => {
        const nav = readFileSync(join(SRC, "components", "ui", "app-layout", "floating-pill-nav.tsx"), "utf8")
        const match = nav.match(/const navLayoutKey\s*=\s*([^\r\n]+)/)
        expect(match).not.toBeNull()
        expect(match![1]).not.toMatch(/activePath|globalQueueOpen/)
    })

    it("EraRail: la capa de vidrio <m.div layout declara layoutDependency", () => {
        const rail = readFileSync(join(SRC, "components", "ui", "era-rail", "era-rail.tsx"), "utf8")
        const glassLayer = rail.match(/<m\.div[\s\S]*?glass-frosted-pill[\s\S]*?\/>/)
        expect(glassLayer).not.toBeNull()
        expect(glassLayer![0]).toMatch(/\blayout\b/)
        expect(glassLayer![0]).toMatch(/\blayoutDependency=/)
    })

    it("SpotlightHero: PaletteAmbient no transiciona filter ni background", () => {
        const hero = readFileSync(join(SRC, "components", "ui", "spotlight", "spotlight-hero.tsx"), "utf8")
        const fnStart = hero.indexOf("function PaletteAmbient")
        const fnEnd = hero.indexOf("interface SpotlightHeroProps")
        expect(fnStart).toBeGreaterThanOrEqual(0)
        expect(fnEnd).toBeGreaterThan(fnStart)
        const paletteAmbient = hero.slice(fnStart, fnEnd)
        expect(paletteAmbient).not.toMatch(/transition-\[[^\]]*(background|filter)/)
    })

    it("SeriesHeroCollapse: no transiciona left ni top", () => {
        const collapse = readFileSync(
            join(SRC, "routes", "series", "$seriesId", "-components", "series-hero-collapse.tsx"),
            "utf8",
        )
        expect(collapse).not.toMatch(/transition-\[[^\]]*\b(left|top)\b/)
    })

    it("era.css: .era-kanji-watermark__stage no transiciona --ink-top/--ink-middle/--ink-bottom", () => {
        const eraCss = readFileSync(join(SRC, "styles", "themes", "era.css"), "utf8")
        expect(eraCss).not.toMatch(/@property\s+--ink-(top|middle|bottom)/)
        expect(eraCss).not.toMatch(/transition:[^;]*--ink-(top|middle|bottom)/)
    })
})
