import { describe, expect, it } from "vitest"
import {
    findActiveChapter,
    findSkippableChapter,
    getChapterSkipKey,
} from "./chapter-navigation"
import type { Chapter } from "./skip-windows"

const chapters: Chapter[] = [
    { startTime: 0, endTime: 85, name: "Opening 1", type: "opening" },
    { startTime: 85, endTime: 600, name: "Episodio" },
    { startTime: 600, endTime: 660, name: "Eyecatch" },
    { startTime: 660, endTime: 1200, name: "Episodio" },
    { startTime: 1200, endTime: 1290, name: "Ending", type: "ending" },
]

const PREFS = { autoSkipIntroPref: true, autoSkipOutroPref: true }

describe("findActiveChapter", () => {
    it("devuelve el capítulo bajo el cursor", () => {
        expect(findActiveChapter(chapters, 10)?.name).toBe("Opening 1")
        expect(findActiveChapter(chapters, 300)?.name).toBe("Episodio")
        expect(findActiveChapter(chapters, 1250)?.name).toBe("Ending")
    })

    it("devuelve null fuera de capítulos", () => {
        expect(findActiveChapter(chapters, 1400)).toBeNull()
        expect(findActiveChapter([], 10)).toBeNull()
    })

    it("ignora capítulos degenerados (< 1s) y prefiere el más específico ante solapamiento (DBS E110/E111)", () => {
        const dbsE110: Chapter[] = [
            { startTime: 0, endTime: 1371.51, name: "Intro", type: "opening" },
            { startTime: 0, endTime: 84.62, name: "OP 02", type: "opening" },
            { startTime: 84.62, endTime: 650, name: "Parte A" },
            { startTime: 1279.64, endTime: 1339.70, name: "ED 10", type: "ending" },
        ]
        expect(findActiveChapter(dbsE110, 10)?.name).toBe("OP 02")
        expect(findActiveChapter(dbsE110, 94)?.name).toBe("Parte A")
        expect(findActiveChapter(dbsE110, 1300)?.name).toBe("ED 10")

        const dbsE111: Chapter[] = [
            { startTime: 0, endTime: 0.03, name: "Intro", type: "opening" },
            { startTime: 0.03, endTime: 85.12, name: "OP 02", type: "opening" },
        ]
        expect(findActiveChapter(dbsE111, 0.01)).toBeNull()
        expect(findActiveChapter(dbsE111, 10)?.name).toBe("OP 02")
    })
})

describe("findSkippableChapter", () => {
    it("con skipIntermediates salta el resumen sin auto-salto de intro, y el OP sigue su preferencia", () => {
        const prefs = { autoSkipIntroPref: false, autoSkipOutroPref: false, skipIntermediates: true }
        expect(findSkippableChapter(chapters, 620, new Set(), prefs)?.name).toBe("Eyecatch")
        expect(findSkippableChapter(chapters, 10, new Set(), prefs)).toBeNull()
    })

    it("encuentra OP/ED según preferencias", () => {
        expect(findSkippableChapter(chapters, 10, new Set(), PREFS)?.name).toBe("Opening 1")
        expect(findSkippableChapter(chapters, 10, new Set(), { ...PREFS, autoSkipIntroPref: false })).toBeNull()
        expect(findSkippableChapter(chapters, 1250, new Set(), PREFS)?.name).toBe("Ending")
    })

    it("encuentra intermedios por palabra clave y respeta los ya saltados", () => {
        expect(findSkippableChapter(chapters, 610, new Set(), PREFS)?.name).toBe("Eyecatch")
        const skipped = new Set([getChapterSkipKey(chapters[2])])
        expect(findSkippableChapter(chapters, 610, skipped, PREFS)).toBeNull()
    })

    it("ignora capítulos normales y respeta la ventana de 0.5s al final", () => {
        expect(findSkippableChapter(chapters, 300, new Set(), PREFS)).toBeNull()
        expect(findSkippableChapter(chapters, 659.8, new Set(), PREFS)).toBeNull()
    })

    it("ignora stubs de intro (< 15s) y contenedores del episodio completo", () => {
        const broken: Chapter[] = [
            { startTime: 0, endTime: 0.03, name: "Intro", type: "opening" },
            { startTime: 0, endTime: 1371.51, name: "Intro", type: "opening" },
            { startTime: 0.03, endTime: 85.12, name: "OP 02", type: "opening" },
        ]
        expect(findSkippableChapter(broken, 10, new Set(), PREFS)?.name).toBe("OP 02")
        expect(findSkippableChapter(broken, 300, new Set(), PREFS)).toBeNull()
    })
})
