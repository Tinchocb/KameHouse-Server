import { describe, expect, it } from "vitest"
import {
    getSegmentStatus,
    hasPostCreditsChapter,
    isNearEnd,
    shouldAutoAdvanceMarathon,
    shouldOutroAdvanceToNext,
    shouldPreviewAdvanceToNext,
    shouldShowNextEpisode,
} from "./next-episode-policy"

describe("getSegmentStatus", () => {
    it("calcula restante y progreso", () => {
        expect(getSegmentStatus(40, 0, 85)).toEqual({ remaining: 45, progress: 47 })
        expect(getSegmentStatus(85, 0, 85)).toEqual({ remaining: 0, progress: 100 })
    })

    it("no divide por cero en ventanas degeneradas", () => {
        expect(getSegmentStatus(10, 10, 10)).toEqual({ remaining: 0, progress: 0 })
    })
})

describe("isNearEnd", () => {
    it("detecta cercanía por tiempo o ventana ED", () => {
        expect(isNearEnd(1400, 1250)).toBe(true)
        expect(isNearEnd(1400, 1000)).toBe(false)
        expect(isNearEnd(1400, 1000, 900)).toBe(true)
        // ED lejano (>180s antes del final): precarga con 90s de antelación al ED.
        expect(isNearEnd(1500, 1160, 1250)).toBe(true)
        expect(isNearEnd(1500, 1150, 1250)).toBe(false)
        expect(isNearEnd(0, 0)).toBe(false)
    })
})

const BASE = {
    mediaFormat: "TV",
    marathonMode: false,
    hasNextEpisode: true,
    total: 1400,
    curr: 1000,
    inEdWindow: false,
}

describe("shouldShowNextEpisode", () => {
    it("muestra cerca del final o en ventana ED", () => {
        expect(shouldShowNextEpisode({ ...BASE, curr: 1390 })).toBe(true)
        expect(shouldShowNextEpisode({ ...BASE, inEdWindow: true })).toBe(true)
        expect(shouldShowNextEpisode(BASE)).toBe(false)
    })

    it("en maratón nunca muestra la tarjeta", () => {
        expect(shouldShowNextEpisode({ ...BASE, curr: 1390, marathonMode: true })).toBe(false)
        expect(shouldShowNextEpisode({ ...BASE, inEdWindow: true, marathonMode: true })).toBe(false)
    })

    it("oculta en películas, maratón puro o sin siguiente", () => {
        expect(shouldShowNextEpisode({ ...BASE, curr: 1390, mediaFormat: "MOVIE" })).toBe(false)
        expect(shouldShowNextEpisode({ ...BASE, curr: 1390, marathonMode: true })).toBe(false)
        expect(shouldShowNextEpisode({ ...BASE, curr: 1390, hasNextEpisode: false })).toBe(false)
    })

})

describe("shouldAutoAdvanceMarathon", () => {
    it("avanza al terminar o en últimos 3s", () => {
        const p = { marathonMode: true, hasNextEpisode: true, hasOnNext: true, mediaFormat: "TV", ended: false, total: 1400, curr: 1000 }
        expect(shouldAutoAdvanceMarathon(p)).toBe(false)
        expect(shouldAutoAdvanceMarathon({ ...p, curr: 1398 })).toBe(true)
        expect(shouldAutoAdvanceMarathon({ ...p, ended: true })).toBe(true)
    })

    it("no avanza sin maratón, sin siguiente o en películas", () => {
        const p = { marathonMode: true, hasNextEpisode: true, hasOnNext: true, mediaFormat: "TV", ended: true, total: 1400, curr: 1000 }
        expect(shouldAutoAdvanceMarathon({ ...p, marathonMode: false })).toBe(false)
        expect(shouldAutoAdvanceMarathon({ ...p, hasNextEpisode: false })).toBe(false)
        expect(shouldAutoAdvanceMarathon({ ...p, hasOnNext: false })).toBe(false)
        expect(shouldAutoAdvanceMarathon({ ...p, mediaFormat: "MOVIE" })).toBe(false)
    })
})

describe("hasPostCreditsChapter", () => {
    it("detecta escena post-créditos real después del ending", () => {
        expect(
            hasPostCreditsChapter(
                [
                    { startTime: 1250, endTime: 1340, name: "Ending" },
                    { startTime: 1340, endTime: 1390, name: "Epílogo" },
                ],
                1340
            )
        ).toBe(true)
    })

    it("ignora adelantos, otros capítulos de ending o colas menores a 5s", () => {
        expect(
            hasPostCreditsChapter(
                [
                    { startTime: 1250, endTime: 1340, name: "Ending" },
                    { startTime: 1340, endTime: 1370, name: "Adelanto" },
                    { startTime: 1370, endTime: 1373, name: "Cierre" },
                ],
                1340
            )
        ).toBe(false)
    })
})

describe("shouldOutroAdvanceToNext", () => {
    const base = {
        marathonMode: false,
        autoSkipOutroPref: false,
        autoPlayNextEpisode: true,
        hasNextEpisode: true,
        hasOnNext: true,
        mediaFormat: "TV",
        chapters: [] as { startTime: number; endTime: number; name: string }[],
        edEnd: 1340,
    }

    it("avanza en maratón cuando hay siguiente episodio", () => {
        expect(shouldOutroAdvanceToNext({ ...base, marathonMode: true })).toBe(true)
    })

    it("avanza con autoSkipOutro + autoPlayNextEpisode si no hay escena post-créditos", () => {
        expect(shouldOutroAdvanceToNext({ ...base, autoSkipOutroPref: true })).toBe(true)
    })

    it("se queda en el episodio si hay escena post-créditos con solo autoSkipOutro", () => {
        expect(
            shouldOutroAdvanceToNext({
                ...base,
                autoSkipOutroPref: true,
                chapters: [{ startTime: 1340, endTime: 1385, name: "Escena posterior" }],
            })
        ).toBe(false)
    })

    it("se queda en el episodio si autoPlayNextEpisode está apagado", () => {
        expect(
            shouldOutroAdvanceToNext({
                ...base,
                autoSkipOutroPref: true,
                autoPlayNextEpisode: false,
            })
        ).toBe(false)
    })

    it("no avanza sin siguiente episodio o en películas independientes", () => {
        expect(shouldOutroAdvanceToNext({ ...base, marathonMode: true, hasNextEpisode: false })).toBe(false)
        expect(shouldOutroAdvanceToNext({ ...base, marathonMode: true, hasOnNext: false })).toBe(false)
        expect(shouldOutroAdvanceToNext({ ...base, marathonMode: true, mediaFormat: "MOVIE" })).toBe(false)
    })

    it("permite avanzar tras una película cuando está dentro de una cola activa con siguiente elemento", () => {
        expect(shouldShowNextEpisode({ ...BASE, curr: 1390, mediaFormat: "MOVIE", isQueuePlayback: true })).toBe(true)
        expect(shouldAutoAdvanceMarathon({ marathonMode: true, hasNextEpisode: true, hasOnNext: true, mediaFormat: "MOVIE", isQueuePlayback: true, ended: true, total: 5400, curr: 5400 })).toBe(true)
        expect(shouldOutroAdvanceToNext({ ...base, marathonMode: true, mediaFormat: "MOVIE", isQueuePlayback: true })).toBe(true)
    })
})

describe("shouldPreviewAdvanceToNext", () => {
    const base = {
        marathonMode: false,
        autoSkipOutroPref: false,
        autoPlayNextEpisode: true,
        hasNextEpisode: true,
        hasOnNext: true,
        mediaFormat: "TV",
        chapters: [] as { startTime: number; endTime: number; name: string }[],
        total: 1400,
        previewEnd: 1400,
    }

    it("avanza en maratón o con autoSkipOutro + autoPlay cuando el adelanto llega al final (<=5s)", () => {
        expect(shouldPreviewAdvanceToNext({ ...base, marathonMode: true })).toBe(true)
        expect(shouldPreviewAdvanceToNext({ ...base, autoSkipOutroPref: true, previewEnd: 1396 })).toBe(true)
    })

    it("se queda en el episodio si restan >5s tras el adelanto o hay escena post-créditos", () => {
        expect(shouldPreviewAdvanceToNext({ ...base, marathonMode: true, previewEnd: 1340 })).toBe(false)
        expect(
            shouldPreviewAdvanceToNext({
                ...base,
                marathonMode: true,
                previewEnd: 1395,
                chapters: [{ startTime: 1395, endTime: 1402, name: "Epílogo" }],
            })
        ).toBe(false)
    })

    it("no avanza sin siguiente episodio, con autoPlay apagado fuera de maratón, ni en película independiente", () => {
        expect(shouldPreviewAdvanceToNext({ ...base, marathonMode: true, hasNextEpisode: false })).toBe(false)
        expect(shouldPreviewAdvanceToNext({ ...base, autoSkipOutroPref: true, autoPlayNextEpisode: false })).toBe(false)
        expect(shouldPreviewAdvanceToNext({ ...base, marathonMode: true, mediaFormat: "MOVIE" })).toBe(false)
    })
})
