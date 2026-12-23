import { describe, expect, it } from "vitest"
import {
    computeAutoStartOffset,
    extendOpeningSkip,
    extendOutroSkip,
    findIntroChapter,
    findOutroChapter,
    isIntroChapter,
    isOutroChapter,
    isValidEndingWindow,
    isValidOpeningWindow,
    isValidPreviewWindow,
    OPENING_MERGE_GAP_S,
    recapFromTitleCard,
    resolveActiveEd,
    resolveActiveOp,
    resolveEdWindow,
    resolveOpWindow,
    resolvePreviewWindow,
    resolveRecapWindow,
    resolveUnifiedOpeningWindow,
    shouldAutoSkip,
    shouldAutoSkipOutro,
    snapSmallIntroStart,
    type Chapter,
} from "./skip-windows"

describe("resolveRecapWindow", () => {
    it("prioriza las marcas del archivo sobre AniSkip", () => {
        expect(resolveRecapWindow({ recap: { startTime: 0, endTime: 60 } }, [
            { name: "Resumen", startTime: 0, endTime: 45 },
        ])).toEqual({ startTime: 0, endTime: 45, source: "chapters" })
    })

    it("reconoce el tipo prologue aun con nombre genérico", () => {
        expect(resolveRecapWindow(undefined, [{ name: "Chapter 1", type: "prologue", startTime: 0, endTime: 45 }])?.endTime).toBe(45)
    })

    it("no inventa resumen ni admite intervalos inválidos", () => {
        expect(resolveRecapWindow(undefined, [{ name: "Episode", startTime: 0, endTime: 200 }])).toBeUndefined()
        expect(resolveRecapWindow({ recap: { startTime: 0, endTime: NaN } }, [
            { name: "Resumen", startTime: 45, endTime: 0 },
        ])).toBeUndefined()
    })

    it("un capítulo 'Resumen' gana sobre la placa del título", () => {
        const op = { startTime: 0, endTime: 110, source: "aniskip" }
        expect(resolveRecapWindow(undefined, [{ name: "Resumen", startTime: 0, endTime: 45 }],
            { titleStart: 171.46, songEnd: 98.81 }, op))
            .toEqual({ startTime: 0, endTime: 45, source: "chapters" })
    })

    it("el recap de AniSkip gana sobre la placa del título", () => {
        const op = { startTime: 0, endTime: 110, source: "aniskip" }
        expect(resolveRecapWindow({ recap: { startTime: 0, endTime: 60 } }, [],
            { titleStart: 171.46, songEnd: 98.81 }, op))
            .toEqual({ startTime: 0, endTime: 60, source: "aniskip" })
    })

    it("sin capítulos ni AniSkip usa la placa del título", () => {
        const op = { startTime: 0, endTime: 110, source: "aniskip" }
        expect(resolveRecapWindow(undefined, [], { titleStart: 171.46, songEnd: 98.81 }, op))
            .toEqual({ startTime: 110, endTime: 171.46, source: "subtitle" })
    })
    it("rechaza stubs de OP menores a 15s (ej. DBS E111/E112 0.00..0.03s 'Intro') pero respeta manual", () => {
        expect(isValidOpeningWindow({ startTime: 0, endTime: 0.03, source: "chapters" }, 1372)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 0, endTime: 14.9, source: "chapters" }, 1372)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 0, endTime: 15, source: "chapters" }, 1372)).toBe(true)
        expect(isValidOpeningWindow({ startTime: 0, endTime: 5, source: "manual" }, 1372)).toBe(true)

        const dbsE111Chapters: Chapter[] = [
            { name: "Intro", startTime: 0, endTime: 0.03, type: "opening" },
            { name: "OP 02", startTime: 0.03, endTime: 85.12, type: "opening" },
            { name: "Parte A", startTime: 85.12, endTime: 650 },
        ]
        expect(findIntroChapter(dbsE111Chapters)).toEqual(dbsE111Chapters[1])
    })

    it("rechaza recaps comunitarios falsos de AniSkip muy posteriores al OP (ej. DBS E001 143.33–233.33) y cae a titleCard", () => {
        const bdOp = { startTime: 0, endTime: 85.08, source: "chapters" }
        const aniskipOp = { startTime: 3.39, endTime: 93.39, source: "aniskip" }
        const bogusRecap = { recap: { startTime: 143.33, endTime: 233.33 } }

        expect(resolveRecapWindow(bogusRecap, [], undefined, bdOp)).toBeUndefined()
        expect(resolveRecapWindow(bogusRecap, [], undefined, aniskipOp)).toBeUndefined()
        // Con placa del título disponible, usa la placa en lugar del recap comunitario falso
        expect(resolveRecapWindow(bogusRecap, [], { titleStart: 165.88, songEnd: 83.63 }, bdOp))
            .toEqual({ startTime: 85.08, endTime: 165.88, source: "subtitle" })
        // Un recap legítimo separado por 30s (escena corta) o medido desde subtítulos sigue siendo válido
        expect(resolveRecapWindow({ recap: { startTime: 120, endTime: 150 } }, [], undefined, { startTime: 0, endTime: 90, source: "aniskip" }))
            .toEqual({ startTime: 120, endTime: 150, source: "aniskip" })
        expect(resolveRecapWindow({ recap: { startTime: 143.33, endTime: 233.33 }, recapSource: "subtitle" }, [], undefined, bdOp))
            .toEqual({ startTime: 143.33, endTime: 233.33, source: "subtitle" })
    })
})

describe("recapFromTitleCard", () => {
    it("va del fin del opening conocido a la placa del título", () => {
        const op = { startTime: 0, endTime: 110, source: "aniskip" }
        expect(recapFromTitleCard({ titleStart: 171.46, songEnd: 98.81 }, op))
            .toEqual({ startTime: 110, endTime: 171.46, source: "subtitle" })
    })

    it("sin opening conocido parte del fin del karaoke", () => {
        expect(recapFromTitleCard({ titleStart: 171.46, songEnd: 98.81 }, undefined))
            .toEqual({ startTime: 98.81, endTime: 171.46, source: "subtitle" })
    })

    it("sin placa o con placa no encontrada no hay resumen", () => {
        expect(recapFromTitleCard(undefined, undefined)).toBeUndefined()
        expect(recapFromTitleCard({ titleStart: -1, songEnd: 0 }, undefined)).toBeUndefined()
    })

    it("sin opening ni karaoke visto no hay resumen", () => {
        expect(recapFromTitleCard({ titleStart: 171, songEnd: 0 }, undefined)).toBeUndefined()
    })

    it("un título pegado al opening (menos de 10 s) no es resumen", () => {
        const op = { startTime: 0, endTime: 110, source: "aniskip" }
        expect(recapFromTitleCard({ titleStart: 115, songEnd: 0 }, op)).toBeUndefined()
    })

    it("un tramo de más de 180 s no se toma por resumen", () => {
        const op = { startTime: 0, endTime: 110, source: "aniskip" }
        expect(recapFromTitleCard({ titleStart: 400, songEnd: 0 }, op)).toBeUndefined()
    })

    it("ignora un opening inválido (más de 300 s) y usa el fin del karaoke", () => {
        const op = { startTime: 0, endTime: 900, source: "aniskip" }
        expect(recapFromTitleCard({ titleStart: 171.46, songEnd: 98.81 }, op))
            .toEqual({ startTime: 98.81, endTime: 171.46, source: "subtitle" })
    })
})

describe("resolveActiveOp", () => {
    it("rechaza una intro de 1200 segundos incluso si llega de caché o capítulos", () => {
        const broken = { startTime: 90, endTime: 1390, source: "chapters" }
        expect(resolveActiveOp(broken, 1400)?.source).toBe("heuristic")
        expect(resolveOpWindow({ op: broken }, [{ ...broken, name: "Intro" }], { opStart: 90, opEnd: 1390 })).toBeUndefined()
    })
    it("recurre al capítulo válido si la marca externa está corrupta", () => {
        expect(resolveOpWindow({ op: { startTime: 0, endTime: Infinity } }, [{ name: "OP", startTime: 10, endTime: 100 }], undefined))
            .toEqual({ startTime: 10, endTime: 100, source: "chapters" })
    })
    it("respeta datos explícitos", () => {
        const op = { startTime: 10, endTime: 100, source: "aniskip" }
        expect(resolveActiveOp(op, 1400, "TV")).toBe(op)
    })

    it("no inventa OP en películas", () => {
        expect(resolveActiveOp(undefined, 7200, "MOVIE")).toBeUndefined()
    })

    it("ajusta a 00:00 un arranque <=6s sin capítulo previo (lead-in) y respeta cold opens", () => {
        expect(resolveActiveOp({ startTime: 5, endTime: 95, source: "aniskip" }, 1400, "TV"))
            .toEqual({ startTime: 0, endTime: 95, source: "aniskip" })
        expect(resolveActiveOp({ startTime: 5, endTime: 95, source: "aniskip" }, 1400, "TV", [
            { name: "Escena inicial", startTime: 0, endTime: 4.8 },
        ])).toEqual({ startTime: 5, endTime: 95, source: "aniskip" })
        expect(resolveActiveOp({ startTime: 5, endTime: 95, source: "aniskip" }, 1400, "TV", [
            { name: "Prólogo", startTime: 0, endTime: 4.8 },
        ])).toEqual({ startTime: 0, endTime: 95, source: "aniskip" })
        expect(snapSmallIntroStart(6)).toBe(0)
        expect(snapSmallIntroStart(6.1)).toBe(6.1)
    })

    it("aplica heurística 0-85s solo si dura >10min", () => {
        expect(resolveActiveOp(undefined, 1400, "TV")).toEqual({ startTime: 0, endTime: 85, source: "heuristic" })
        expect(resolveActiveOp(undefined, 300, "TV")).toBeUndefined()
    })

    it("rechaza OPs tardíos mid-episode (258-324s, opEnd=273 propagado) sin romper 0-108s ni cold opens válidos", () => {
        // Falsos positivos mid-episode (ej. Dragon Ball E012 258-324s y caché envenenada opEnd=273)
        expect(isValidOpeningWindow({ startTime: 258, endTime: 324, source: "subtitle" }, 1479)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 258, endTime: 324, source: "propagated" }, 1479)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 258, endTime: 324, source: "heuristic" }, 1479)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 183, endTime: 273, source: "propagated" }, 1479)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 0, endTime: 273, source: "propagated" }, 1479)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 380, endTime: 470, source: "aniskip" }, 1479)).toBe(false)
        expect(isValidOpeningWindow({ startTime: 380, endTime: 470, source: "chapters" }, 1479)).toBe(false)

        // OPs válidos en t=0 (Dragon Ball 0-108s) y cold opens legítimos
        expect(isValidOpeningWindow({ startTime: 0, endTime: 108, source: "fpcross" }, 1479)).toBe(true)
        expect(isValidOpeningWindow({ startTime: 0, endTime: 108, source: "propagated" }, 1479)).toBe(true)
        expect(isValidOpeningWindow({ startTime: 0, endTime: 108, source: "subtitle" }, 1479)).toBe(true)
        expect(isValidOpeningWindow({ startTime: 126, endTime: 216, source: "aniskip" }, 1479)).toBe(true)
        expect(isValidOpeningWindow({ startTime: 126, endTime: 216, source: "propagated" }, 1479)).toBe(true)
        expect(isValidOpeningWindow({ startTime: 240, endTime: 330, source: "aniskip" }, 1479)).toBe(true)
        expect(isValidOpeningWindow({ startTime: 240, endTime: 330, source: "chapters" }, 1479)).toBe(true)

        // Manual siempre se respeta
        expect(isValidOpeningWindow({ startTime: 400, endTime: 490, source: "manual" }, 1479)).toBe(true)

        // Un OP propagado tardío nunca debe bloquear t=0 ni suprimir el fallback heurístico 0..85s
        const poisonedPropagated = { startTime: 183, endTime: 273, source: "propagated" }
        expect(resolveOpWindow(undefined, [], { opStart: 183, opEnd: 273 })).toBeUndefined()
        expect(resolveOpWindow(undefined, [], { opStart: 258, opEnd: 324 })).toBeUndefined()
        expect(resolveActiveOp(poisonedPropagated, 1479, "TV")).toEqual({
            startTime: 0,
            endTime: 85,
            source: "heuristic",
        })
        expect(
            resolveUnifiedOpeningWindow({
                skipTimesOp: poisonedPropagated,
                total: 1479,
                mediaFormat: "TV",
            }),
        ).toMatchObject({
            startTime: 0,
            endTime: 85,
            source: "heuristic",
            canAutoSkip: false,
        })
    })
})

describe("resolveActiveEd", () => {
    it("confía en marcas reales medidas", () => {
        const ed = { startTime: 1200, endTime: 1290, source: "aniskip" }
        expect(resolveActiveEd(ed, 1400, "TV")).toEqual(ed)
    })

    it("lleva endTime malformado hasta el final completo del episodio", () => {
        const ed = { startTime: 1200, endTime: 1201, source: "aniskip" }
        expect(resolveActiveEd(ed, 1400, "TV")?.endTime).toBe(1400)

        const edValid = { startTime: 1300, endTime: 1301, source: "aniskip" }
        expect(resolveActiveEd(edValid, 1400, "TV")).toEqual({ startTime: 1300, endTime: 1400, source: "aniskip" })
    })

    it("mantiene el fin en total cuando el outro termina al cierre del archivo", () => {
        const ed = { startTime: 1300, endTime: 1400, source: "aniskip" }
        expect(resolveActiveEd(ed, 1400, "TV")?.endTime).toBe(1400)
    })

    it("usa heurística hasta el final si el inicio cae fuera del video", () => {
        const ed = { startTime: 1500, endTime: 1600, source: "aniskip" }
        const res = resolveActiveEd(ed, 1400, "TV")
        expect(res?.source).toBe("heuristic")
        expect(res?.endTime).toBe(1400)
    })

    it("no inventa ED en películas ni videos cortos", () => {
        expect(resolveActiveEd(undefined, 7200, "MOVIE")).toBeUndefined()
        expect(resolveActiveEd(undefined, 200, "TV")).toBeUndefined()
    })

    it("rechaza EDs no manuales corruptos a mitad de episodio (ej. DBZ E128, E154, DB, GT) y cae a heurística", () => {
        // DBZ E128: 1006.3-1133.8 en episodio de 1479s
        const dbz128 = resolveActiveEd({ startTime: 1006.3, endTime: 1133.8, source: "subtitle" }, 1479, "TV")
        expect(dbz128?.source).toBe("heuristic")
        expect(dbz128?.endTime).toBe(1479)

        // DBZ E154: termina exactamente 240s antes del final (1239 en 1479s)
        expect(resolveActiveEd({ startTime: 1145.2, endTime: 1239.0, source: "subtitle" }, 1479, "TV")?.source).toBe("heuristic")

        // Inicio > 8 min antes del final (total - 480)
        expect(resolveActiveEd({ startTime: 900, endTime: 1000, source: "subtitle" }, 1479, "TV")?.source).toBe("heuristic")

        // Invertido o duración 0
        expect(resolveActiveEd({ startTime: 1350, endTime: 1340, source: "subtitle" }, 1400, "TV")?.source).toBe("heuristic")
        expect(resolveActiveEd({ startTime: 1350, endTime: 1350, source: "subtitle" }, 1400, "TV")?.source).toBe("heuristic")

        // Duración fuera de rango (<30s o >180s)
        expect(resolveActiveEd({ startTime: 1360, endTime: 1380, source: "subtitle" }, 1400, "TV")?.source).toBe("heuristic")
        expect(resolveActiveEd({ startTime: 1190, endTime: 1390, source: "fpcross" }, 1400, "TV")?.source).toBe("heuristic")
    })

    it("respeta EDs con source='manual' aunque sean cortos, largos o tempranos", () => {
        const manualEarly = { startTime: 1006, endTime: 1133, source: "manual" }
        expect(resolveActiveEd(manualEarly, 1479, "TV")).toEqual(manualEarly)

        const manualShort = { startTime: 1370, endTime: 1390, source: "manual" }
        expect(resolveActiveEd(manualShort, 1400, "TV")).toEqual(manualShort)
    })

    it("acepta EDs válidos de DBS (55s), DBZ (57s-98s), GT E064 y créditos largos de películas", () => {
        const dbsEd = { startTime: 1265, endTime: 1320, source: "subtitle" }
        expect(resolveActiveEd(dbsEd, 1358.3, "TV")).toEqual(dbsEd)

        const dbzShortEd = { startTime: 1352.3, endTime: 1409.6, source: "animethemes" }
        expect(resolveActiveEd(dbzShortEd, 1412, "TV")).toEqual(dbzShortEd)

        const dbzStdEd = { startTime: 1365, endTime: 1451.8, source: "subtitle" }
        expect(resolveActiveEd(dbzStdEd, 1479, "TV")).toEqual(dbzStdEd)

        const gtFinaleEd = { startTime: 1227.4, endTime: 1342.2, source: "subtitle" }
        expect(resolveActiveEd(gtFinaleEd, 1449.5, "TV")).toEqual(gtFinaleEd)

        const movieCredits = { startTime: 5000, endTime: 5300, source: "chapters" }
        expect(resolveActiveEd(movieCredits, 5400, "MOVIE")).toEqual(movieCredits)

        expect(isValidEndingWindow(dbsEd, 1358.3, "TV")).toBe(true)
        expect(isValidEndingWindow({ startTime: 1006, endTime: 1133, source: "subtitle" }, 1479, "TV")).toBe(false)
    })
})

describe("shouldAutoSkip", () => {
    it("acepta fuentes confiables", () => {
        for (const s of ["manual", "aniskip", "chapters", "animethemes", "fpcross", "subtitle"]) {
            expect(shouldAutoSkip(s)).toBe(true)
            expect(shouldAutoSkipOutro(s)).toBe(true)
        }
    })

    it("rechaza heurística y fuentes desconocidas para auto-skip", () => {
        expect(shouldAutoSkip("heuristic")).toBe(false)
        expect(shouldAutoSkipOutro("heuristic")).toBe(false)
        expect(shouldAutoSkip("random")).toBe(false)
        expect(shouldAutoSkipOutro("random")).toBe(false)
    })
})

const chapters: Chapter[] = [
    { startTime: 0, endTime: 85, name: "Opening 1", type: "opening" },
    { startTime: 85, endTime: 1200, name: "Episodio" },
    { startTime: 1200, endTime: 1290, name: "Ending", type: "ending" },
]

describe("detección de capítulos", () => {
    it("detecta OP/ED por tipo y por nombre", () => {
        expect(isIntroChapter(chapters[0])).toBe(true)
        expect(isIntroChapter({ startTime: 0, endTime: 10, name: "OP2" })).toBe(true)
        expect(isIntroChapter(chapters[1])).toBe(false)
        expect(isOutroChapter(chapters[2])).toBe(true)
        expect(isOutroChapter({ startTime: 0, endTime: 10, name: "Créditos finales" })).toBe(true)
        expect(isOutroChapter(chapters[1])).toBe(false)
    })

    it("encuentra el primer capítulo OP/ED", () => {
        expect(findIntroChapter(chapters)?.name).toBe("Opening 1")
        expect(findOutroChapter(chapters)?.name).toBe("Ending")
        expect(findIntroChapter([chapters[1]])).toBeUndefined()
    })
})

describe("resolveOpWindow", () => {
    const chapters: Chapter[] = [
        { startTime: 0, endTime: 30, name: "Prologue" },
        { startTime: 30, endTime: 120, name: "Opening 1" },
    ]

    it("prioriza fuentes medidas en DB > capítulos MKV > AniSkip comunitario > propagado > heurístico", () => {
        // Capítulos MKV embebidos ganan sobre AniSkip comunitario (DBS E110: BD 0..84.62 vs AniSkip 4.99..94.99)
        expect(resolveOpWindow({ op: { startTime: 5, endTime: 95 }, opSource: "community" }, chapters, undefined))
            .toEqual({ startTime: 30, endTime: 120, source: "chapters" })
        expect(resolveOpWindow(
            { op: { startTime: 4.99, endTime: 94.99 }, opSource: "aniskip" },
            [
                { name: "Intro", startTime: 0, endTime: 1371.51, type: "opening" },
                { name: "OP 02", startTime: 0, endTime: 84.62, type: "opening" },
            ],
            undefined,
        )).toEqual({ startTime: 0, endTime: 84.62, source: "chapters" })

        // Fuentes medidas sobre el archivo ganan sobre capítulos MKV
        for (const measured of ["manual", "animethemes", "fpcross", "subtitle"] as const) {
            expect(resolveOpWindow({ op: { startTime: 5, endTime: 95 }, opSource: measured }, chapters, undefined))
                .toEqual({ startTime: 5, endTime: 95, source: measured })
        }

        // Sin capítulos, AniSkip comunitario conserva su origen y gana sobre caché propagada
        expect(resolveOpWindow({ op: { startTime: 5, endTime: 95 } }, [], { opStart: 0, opEnd: 85 }))
            .toEqual({ startTime: 5, endTime: 95, source: "aniskip" })
    })

    it("una ventana heurística (copia del episodio anterior) no pisa al capítulo OP", () => {
        // El auto-salto por capítulo y el botón deben apuntar al mismo final de intro.
        const opChapters: Chapter[] = [{ startTime: 0, endTime: 80, name: "OP" }]
        expect(resolveOpWindow({ op: { startTime: 0, endTime: 90 }, opSource: "heuristic" }, opChapters, undefined))
            .toEqual({ startTime: 0, endTime: 80, source: "chapters" })
        expect(resolveOpWindow({ op: { startTime: 0, endTime: 90 }, opSource: "heuristic" }, [], undefined))
            .toEqual({ startTime: 0, endTime: 90, source: "heuristic" })
    })

    it("sin AniSkip usa el capítulo del archivo", () => {
        expect(resolveOpWindow(undefined, chapters, { opStart: 1, opEnd: 2 }))
            .toEqual({ startTime: 30, endTime: 120, source: "chapters" })
    })

    it("sin capítulo usa lo aprendido de la serie", () => {
        expect(resolveOpWindow(undefined, [], { opStart: 10, opEnd: 100 }))
            .toEqual({ startTime: 10, endTime: 100, source: "propagated" })
    })

    it("ignora una caché incompleta o ausente", () => {
        expect(resolveOpWindow(undefined, [], { opStart: 10 })).toBeUndefined()
        expect(resolveOpWindow(undefined, [], { opEnd: 100 })).toBeUndefined()
        expect(resolveOpWindow(undefined, [], undefined)).toBeUndefined()
    })

    it("acepta 0 como inicio válido de la caché", () => {
        expect(resolveOpWindow(undefined, [], { opStart: 0, opEnd: 85 }))
            .toEqual({ startTime: 0, endTime: 85, source: "propagated" })
    })
})

describe("resolveEdWindow", () => {
    const chapters: Chapter[] = [{ startTime: 1300, endTime: 1400, name: "Ending" }]

    it("prioriza fuentes medidas en DB > capítulos MKV > AniSkip comunitario", () => {
        // Capítulos MKV ganan sobre AniSkip comunitario (DBS E110 ED 10 vs AniSkip)
        expect(resolveEdWindow({ ed: { startTime: 1300, endTime: 1390 }, edSource: "community" }, chapters, undefined, 1400))
            .toEqual({ startTime: 1300, endTime: 1400, source: "chapters" })
        expect(resolveEdWindow(
            { ed: { startTime: 1278, endTime: 1372 }, edSource: "aniskip" },
            [{ name: "ED 10", startTime: 1279.64, endTime: 1339.70, type: "ending" }],
            undefined,
            1371.51,
        )).toEqual({ startTime: 1279.64, endTime: 1339.70, source: "chapters" })

        // Fuentes medidas ganan sobre capítulos MKV
        for (const measured of ["manual", "animethemes", "fpcross", "subtitle"] as const) {
            expect(resolveEdWindow({ ed: { startTime: 1300, endTime: 1390 }, edSource: measured }, chapters, undefined, 1400))
                .toEqual({ startTime: 1300, endTime: 1390, source: measured })
        }

        // Sin capítulos, AniSkip comunitario conserva su origen
        expect(resolveEdWindow({ ed: { startTime: 1300, endTime: 1390 }, edSource: "community" }, [], undefined, 1400))
            .toEqual({ startTime: 1300, endTime: 1390, source: "community" })
    })

    it("si AniSkip no trae fin, termina en la duración", () => {
        expect(resolveEdWindow({ ed: { startTime: 1300, endTime: 0 } }, [], undefined, 1400))
            .toEqual({ startTime: 1300, endTime: 1400, source: "aniskip" })
        expect(resolveEdWindow({ ed: { startTime: 1300, endTime: 0 } }, [], undefined, 0))
            .toEqual({ startTime: 1300, endTime: 0, source: "aniskip" })
    })

    it("sin AniSkip usa el capítulo del archivo", () => {
        expect(resolveEdWindow(undefined, chapters, { edOffset: 1, edEnd: 2 }, 1400))
            .toEqual({ startTime: 1300, endTime: 1400, source: "chapters" })
    })

    it("sin capítulo usa la caché de la serie, con fin propio o la duración", () => {
        expect(resolveEdWindow(undefined, [], { edOffset: 1320, edEnd: 1395 }, 1400))
            .toEqual({ startTime: 1320, endTime: 1395, source: "propagated" })
        expect(resolveEdWindow(undefined, [], { edOffset: 1320 }, 1400))
            .toEqual({ startTime: 1320, endTime: 1400, source: "propagated" })
        expect(resolveEdWindow(undefined, [], { edOffset: 1320, edEnd: 0 }, 1400))
            .toEqual({ startTime: 1320, endTime: 1400, source: "propagated" })
    })

    it("una ventana heurística de ED no pisa al capítulo Ending del archivo", () => {
        expect(resolveEdWindow({ ed: { startTime: 1350, endTime: 1440 }, edSource: "heuristic" }, chapters, undefined, 1400))
            .toEqual({ startTime: 1300, endTime: 1400, source: "chapters" })
        expect(resolveEdWindow({ ed: { startTime: 1350, endTime: 1440 }, edSource: "heuristic" }, [], undefined, 1400))
            .toEqual({ startTime: 1350, endTime: 1440, source: "heuristic" })
    })

    it("re-ancla el ED cuando llega edEpisodeLength tras cargar la duración real", () => {
        expect(resolveEdWindow({ ed: { startTime: 1300, endTime: 1390 }, edEpisodeLength: 1400 }, [], undefined, 1420))
            .toEqual({ startTime: 1320, endTime: 1410, source: "aniskip" })
    })

    it("la caché no vale sin duración conocida ni con offset cero", () => {
        expect(resolveEdWindow(undefined, [], { edOffset: 1320 }, 0)).toBeUndefined()
        expect(resolveEdWindow(undefined, [], { edOffset: 0 }, 1400)).toBeUndefined()
        expect(resolveEdWindow(undefined, [], undefined, 1400)).toBeUndefined()
    })

    it("rechaza EDs no manuales corruptos (DBZ E128, Kai E013, caché envenenada) y recurre a capítulo válido", () => {
        // DBZ E128 corrupt subtitle ED cae al capítulo válido si existe, o undefined si no
        expect(
            resolveEdWindow(
                { ed: { startTime: 1006.3, endTime: 1133.8 }, edSource: "subtitle" },
                [{ startTime: 1365, endTime: 1451, name: "Ending" }],
                undefined,
                1479,
            )
        ).toEqual({ startTime: 1365, endTime: 1451, source: "chapters" })

        expect(
            resolveEdWindow(
                { ed: { startTime: 1006.3, endTime: 1133.8 }, edSource: "subtitle" },
                [],
                { edOffset: 1006.3, edEnd: 1133.8, edDuration: 1479 },
                1479,
            )
        ).toBeUndefined()

        // DBZ Kai E013: ED inicia después de EOF
        expect(
            resolveEdWindow(
                { ed: { startTime: 1291, endTime: 1366 }, edSource: "aniskip" },
                [],
                undefined,
                1281.3,
            )
        ).toBeUndefined()

        // Manual sigue respetándose aunque sea temprano
        expect(
            resolveEdWindow(
                { ed: { startTime: 1006.3, endTime: 1133.8 }, edSource: "manual" },
                [],
                undefined,
                1479,
            )
        ).toEqual({ startTime: 1006.3, endTime: 1133.8, source: "manual" })
    })
})

describe("computeAutoStartOffset", () => {
    it("salta intro en t<=2 y suma resumen contiguo cuando está habilitado", () => {
        expect(
            computeAutoStartOffset({
                enabled: true,
                skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
                skipTimesRecap: { startTime: 90, endTime: 145, source: "subtitle" },
                chapters: [],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(145)
    })

    it("salta resumen en t<=2 y suma opening contiguo", () => {
        expect(
            computeAutoStartOffset({
                enabled: true,
                skipTimesOp: { startTime: 45, endTime: 135, source: "aniskip" },
                skipTimesRecap: { startTime: 0, endTime: 45, source: "chapters" },
                chapters: [],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(135)
    })

    it("salta capítulo de intro cuando inicia en t<=2", () => {
        expect(
            computeAutoStartOffset({
                enabled: true,
                chapters: [{ name: "Opening", startTime: 1, endTime: 88 }],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(88)
    })

    it("salta intro que inicia en t<=6s (lead-in) y funde resumen con hasta 5s de hueco", () => {
        expect(
            computeAutoStartOffset({
                enabled: true,
                skipTimesOp: { startTime: 5, endTime: 95, source: "aniskip" },
                skipTimesRecap: { startTime: 99, endTime: 150, source: "subtitle" },
                chapters: [],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(150)
        expect(
            computeAutoStartOffset({
                enabled: true,
                skipTimesOp: { startTime: 5, endTime: 95, source: "aniskip" },
                chapters: [{ name: "Cold Open", startTime: 0, endTime: 4.8 }],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(0)
    })

    it("re-ancla la caché propagada cuando edDuration difiere de la duración local", () => {
        expect(
            resolveEdWindow(undefined, [], { edOffset: 1300, edEnd: 1390, edDuration: 1400 }, 1430)
        ).toEqual({ startTime: 1330, endTime: 1420, source: "propagated" })
    })

    it("extendOpeningSkip funde huecos de <=5s y separa escenas de >5s", () => {
        expect(extendOpeningSkip(90, { startTime: 94.5, endTime: 145, source: "subtitle" }, 1400)).toBe(145)
        expect(extendOpeningSkip(90, { startTime: 96, endTime: 145, source: "subtitle" }, 1400)).toBe(90)
        expect(extendOpeningSkip(90, { startTime: 92, endTime: 145, source: "subtitle" }, 0)).toBe(145)
    })

    it("no salta cold opens (startTime > 6), heurísticas, películas ni si está deshabilitado", () => {
        expect(
            computeAutoStartOffset({
                enabled: true,
                skipTimesOp: { startTime: 40, endTime: 130, source: "aniskip" },
                chapters: [],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(0)
        expect(
            computeAutoStartOffset({
                enabled: true,
                skipTimesOp: { startTime: 0, endTime: 85, source: "heuristic" },
                chapters: [],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(0)
        expect(
            computeAutoStartOffset({
                enabled: true,
                skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
                chapters: [],
                duration: 7200,
                mediaFormat: "MOVIE",
            })
        ).toBe(0)
        expect(
            computeAutoStartOffset({
                enabled: false,
                skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
                chapters: [],
                duration: 1400,
                mediaFormat: "TV",
            })
        ).toBe(0)
    })
})

describe("extendOutroSkip", () => {
    it("suma un adelanto contiguo al final del outro", () => {
        const chapters: Chapter[] = [
            { name: "Ending", startTime: 1250, endTime: 1340 },
            { name: "Adelanto", startTime: 1340, endTime: 1370 },
        ]
        expect(extendOutroSkip(1340, chapters, 1400)).toBe(1370)
    })

    it("no salta una escena post-créditos intermedia antes del adelanto", () => {
        const chapters: Chapter[] = [
            { name: "Ending", startTime: 1250, endTime: 1340 },
            { name: "Escena posterior", startTime: 1340, endTime: 1375 },
            { name: "Next episode preview", startTime: 1375, endTime: 1400 },
        ]
        expect(extendOutroSkip(1340, chapters, 1400)).toBe(1340)
    })

    it("ignora adelantos fuera de la duración total", () => {
        const chapters: Chapter[] = [
            { name: "Adelanto", startTime: 1340, endTime: 1450 },
        ]
        expect(extendOutroSkip(1340, chapters, 1400)).toBe(1340)
    })

    it("extiende el outro con un preview guardado en DB cuando es contiguo", () => {
        expect(extendOutroSkip(1340, [], 1400, { startTime: 1340.5, endTime: 1370, source: "subtitle" })).toBe(1370)
        expect(extendOutroSkip(1340, [], 1400, { startTime: 1350, endTime: 1370, source: "subtitle" })).toBe(1340)
    })
})

describe("resolvePreviewWindow", () => {
    it("prioriza el capítulo preview y si no usa el de DB", () => {
        const chap = [{ name: "Avance", startTime: 1350, endTime: 1380 }]
        expect(resolvePreviewWindow({ preview: { startTime: 1345, endTime: 1375 }, previewSource: "subtitle" }, chap))
            .toEqual({ startTime: 1350, endTime: 1380, source: "chapters" })
        expect(resolvePreviewWindow({ preview: { startTime: 1345, endTime: 1375 }, previewSource: "subtitle" }, []))
            .toEqual({ startTime: 1345, endTime: 1375, source: "subtitle" })
    })

    it("descarta previews no manuales corruptos antes o dentro del ED (ej. GT E015/E017)", () => {
        const gtEd = { startTime: 1350.3, endTime: 1446.1 }
        expect(
            resolvePreviewWindow({ preview: { startTime: 1311.2, endTime: 1335.6 }, previewSource: "fpcross" }, [], 1480, gtEd)
        ).toBeUndefined()
        expect(
            resolvePreviewWindow({ preview: { startTime: 1366.8, endTime: 1434.4 }, previewSource: "fpcross" }, [], 1480, gtEd)
        ).toBeUndefined()
        expect(
            resolvePreviewWindow({ preview: { startTime: 1450, endTime: 1478 }, previewSource: "subtitle" }, [], 1480, gtEd)
        ).toEqual({ startTime: 1450, endTime: 1478, source: "subtitle" })
        expect(isValidPreviewWindow({ startTime: 1100, endTime: 1130, source: "subtitle" }, 1480)).toBe(false)
    })
})

describe("resolveUnifiedOpeningWindow", () => {
    it("fusiona OP -> Recap y Recap -> OP contiguos o con hueco <= 25s en una sola ventana", () => {
        expect(OPENING_MERGE_GAP_S).toBe(25)
        const opToRecap = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 102, endTime: 150, source: "subtitle" },
            chapters: [{ name: "Episodio", startTime: 90, endTime: 1200 }],
            total: 1400,
            mediaFormat: "TV",
        })
        expect(opToRecap).toMatchObject({
            startTime: 0,
            endTime: 150,
            includesOp: true,
            includesRecap: true,
            includesMergedOpRecap: true,
            canAutoSkip: true,
        })
        expect(opToRecap?.standaloneRecap).toBeUndefined()

        const recapToOp = resolveUnifiedOpeningWindow({
            skipTimesRecap: { startTime: 4, endTime: 45, source: "chapters" },
            skipTimesOp: { startTime: 57, endTime: 147, source: "aniskip" },
            total: 1400,
            mediaFormat: "TV",
        })
        expect(recapToOp).toMatchObject({
            startTime: 0,
            endTime: 147,
            includesOp: true,
            includesRecap: true,
            includesMergedOpRecap: true,
            canAutoSkip: true,
        })
        expect(recapToOp?.standaloneRecap).toBeUndefined()
    })

    it("fusiona intervalos solapados/anidados, respeta cold open y soporta total <= 0 (Infinity)", () => {
        const overlapped = resolveUnifiedOpeningWindow({
            skipTimesRecap: { startTime: 123, endTime: 185, source: "aniskip" },
            skipTimesOp: { startTime: 126, endTime: 216, source: "aniskip" },
            total: 0,
        })
        expect(overlapped).toMatchObject({
            startTime: 123,
            endTime: 216,
            includesMergedOpRecap: true,
        })

        const nested = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 5, endTime: 95, source: "aniskip" },
            skipTimesRecap: { startTime: 20, endTime: 60, source: "subtitle" },
            chapters: [{ name: "Cold Open", startTime: 0, endTime: 4.8 }],
            total: 1400,
        })
        expect(nested).toMatchObject({
            startTime: 5,
            endTime: 95,
            includesMergedOpRecap: true,
        })
    })

    it("mantiene separados OP y resumen con hueco > 15s (30s+) o con capítulo narrativo intermedio", () => {
        const storyGap30 = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 120, endTime: 150, source: "subtitle" },
            total: 1400,
        })
        expect(storyGap30).toMatchObject({
            startTime: 0,
            endTime: 90,
            includesOp: true,
            includesRecap: false,
            includesMergedOpRecap: false,
            standaloneRecap: { startTime: 120, endTime: 150, source: "subtitle" },
        })

        const storyChapterInGap = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 100, endTime: 150, source: "subtitle" },
            chapters: [{ name: "Escena", startTime: 90, endTime: 100 }],
            total: 1400,
        })
        expect(storyChapterInGap).toMatchObject({
            startTime: 0,
            endTime: 90,
            includesMergedOpRecap: false,
            standaloneRecap: { startTime: 100, endTime: 150, source: "subtitle" },
        })
    })

    it("suprime OP heurístico (0..85) cuando existe un resumen real para no partir ni fusionar falso OP", () => {
        const recapWithImplicitHeuristic = resolveUnifiedOpeningWindow({
            skipTimesRecap: { startTime: 105, endTime: 165, source: "subtitle" },
            total: 1400,
            mediaFormat: "TV",
        })
        expect(recapWithImplicitHeuristic).toMatchObject({
            startTime: 105,
            endTime: 165,
            includesOp: false,
            includesRecap: true,
            includesMergedOpRecap: false,
        })
        expect(recapWithImplicitHeuristic?.standaloneRecap).toBeUndefined()

        const recapWithExplicitHeuristicOp = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 85, source: "heuristic" },
            skipTimesRecap: { startTime: 0, endTime: 45, source: "chapters" },
            total: 1400,
            mediaFormat: "TV",
        })
        expect(recapWithExplicitHeuristicOp).toMatchObject({
            startTime: 0,
            endTime: 45,
            includesOp: false,
            includesRecap: true,
            includesMergedOpRecap: false,
        })
    })

    it("computeAutoStartOffset funde huecos de <=15s sin capítulo narrativo y respeta huecos de >15s", () => {
        expect(computeAutoStartOffset({
            enabled: true,
            skipTimesOp: { startTime: 4, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 102, endTime: 155, source: "subtitle" },
            chapters: [],
            duration: 1400,
            mediaFormat: "TV",
        })).toBe(155)

        expect(computeAutoStartOffset({
            enabled: true,
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 120, endTime: 155, source: "subtitle" },
            chapters: [],
            duration: 1400,
            mediaFormat: "TV",
        })).toBe(90)
    })

    it("fusiona OP y resumen con hueco de 20s y no separa por bumpers <=7s o capítulos Title Card / Eyecatch", () => {
        const gap20 = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 110, endTime: 155, source: "subtitle" },
            total: 1400,
        })
        expect(gap20).toMatchObject({
            startTime: 0,
            endTime: 155,
            includesOp: true,
            includesRecap: true,
            includesMergedOpRecap: true,
        })
        expect(gap20?.standaloneRecap).toBeUndefined()

        const withTitleBetween = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 95, endTime: 150, source: "subtitle" },
            chapters: [
                { name: "Title Card", startTime: 90, endTime: 95 },
                { name: "Eyecatch", startTime: 95, endTime: 100 },
            ],
            total: 1400,
        })
        expect(withTitleBetween).toMatchObject({
            startTime: 0,
            endTime: 150,
            includesMergedOpRecap: true,
        })

        const withShortTransition = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            skipTimesRecap: { startTime: 93, endTime: 150, source: "subtitle" },
            chapters: [{ name: "Transición", startTime: 90, endTime: 93 }],
            total: 1400,
        })
        expect(withShortTransition).toMatchObject({
            startTime: 0,
            endTime: 150,
            includesMergedOpRecap: true,
        })
    })

    it("absorbe un capítulo Title Card contiguo hasta 5s después del OP o resumen", () => {
        const opPlusTitle = resolveUnifiedOpeningWindow({
            skipTimesOp: { startTime: 0, endTime: 90, source: "aniskip" },
            chapters: [{ name: "Title Card", startTime: 93, endTime: 98 }],
            total: 1400,
        })
        expect(opPlusTitle).toMatchObject({
            startTime: 0,
            endTime: 98,
            includesOp: true,
            includesRecap: false,
            canAutoSkip: true,
        })
    })
})
