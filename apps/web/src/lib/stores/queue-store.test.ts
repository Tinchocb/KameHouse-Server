import { describe, expect, it } from "vitest"
import {
    buildQueueMediaIdRemap,
    isSameQueueItem,
    pickPlayableLocalFile,
    reconcilePlaylistItem,
    resolveMovieEpisodeNumber,
    useQueueStore,
    type PlaylistItem,
} from "./queue-store"
import { useUIStore } from "./ui-store"

function resetStores() {
    useQueueStore.setState({
        playlistQueue: [],
        currentQueueIndex: -1,
        activeQueuePlayItem: null,
        queueRepeatMode: "off",
        queueOpenSignal: 0,
    })
    useUIStore.setState({ globalQueueOpen: false })
}

describe("queue-store addToQueue", () => {
    it("agrega el item y emite la señal de apertura (sin importar el ui-store)", () => {
        resetStores()
        const before = useQueueStore.getState().queueOpenSignal
        useQueueStore.getState().addToQueue({
            id: 1,
            title: "EP 1",
            playableUrl: "/v/1.mp4",
            mediaId: 1,
            episodeNumber: 1,
        })
        const state = useQueueStore.getState()
        expect(state.playlistQueue).toHaveLength(1)
        expect(state.queueOpenSignal).toBe(before + 1)
    })

    it("no duplica items pero mantiene la señal de apertura", () => {
        resetStores()
        const item = { id: 1, title: "EP 1", playableUrl: "/v/1.mp4", mediaId: 1, episodeNumber: 1 }
        useQueueStore.getState().addToQueue(item)
        useQueueStore.getState().addToQueue(item)
        const state = useQueueStore.getState()
        expect(state.playlistQueue).toHaveLength(1)
        expect(state.queueOpenSignal).toBe(2)
    })

    it("con openSidebar:false agrega sin emitir la señal ni abrir el sidebar", () => {
        resetStores()
        useQueueStore.getState().addToQueue(
            { id: 5, title: "EP 5", playableUrl: "/v/5.mp4", mediaId: 5, episodeNumber: 5 },
            { openSidebar: false },
        )
        expect(useQueueStore.getState().playlistQueue).toHaveLength(1)
        expect(useQueueStore.getState().queueOpenSignal).toBe(0)
        expect(useUIStore.getState().globalQueueOpen).toBe(false)
    })

    it("la suscripción del ui-store abre el sidebar al agregar (integración)", () => {
        resetStores()
        expect(useUIStore.getState().globalQueueOpen).toBe(false)
        useQueueStore.getState().addToQueue({
            id: 9,
            title: "EP 9",
            playableUrl: "/v/9.mp4",
            mediaId: 9,
            episodeNumber: 9,
        })
        expect(useUIStore.getState().globalQueueOpen).toBe(true)
    })

    it("deduplica el mismo episodio agregado desde serie (id numérico) y maratón (id path)", () => {
        resetStores()
        useQueueStore.getState().addToQueue({
            id: 10,
            title: "DBZ",
            playableUrl: "/dbz/05.mkv",
            mediaId: 10,
            episodeNumber: 5,
        })
        useQueueStore.getState().addToQueue({
            id: "/dbz/05.mkv",
            title: "Dragon Ball Z",
            playableUrl: "/dbz/05.mkv",
            mediaId: 10,
            episodeNumber: 5,
        })
        expect(useQueueStore.getState().playlistQueue).toHaveLength(1)
    })

    it("no confunde episodios dobles que comparten archivo con distinto episodeNumber", () => {
        resetStores()
        const ep1: PlaylistItem = { id: "/dbz/01-02.mkv", title: "DBZ", playableUrl: "/dbz/01-02.mkv", mediaId: 10, episodeNumber: 1 }
        const ep2: PlaylistItem = { id: "/dbz/01-02.mkv", title: "DBZ", playableUrl: "/dbz/01-02.mkv", mediaId: 10, episodeNumber: 2 }
        expect(isSameQueueItem(ep1, ep2)).toBe(false)
        useQueueStore.getState().addToQueue(ep1, { openSidebar: false })
        useQueueStore.getState().addToQueue(ep2, { openSidebar: false })
        expect(useQueueStore.getState().playlistQueue).toHaveLength(2)
    })

    it("ignora items con playableUrl vacío y hidrata metadatos faltantes al deduplicar", () => {
        resetStores()
        useQueueStore.getState().addToQueue({
            id: 7,
            title: "Broly",
            playableUrl: "",
            mediaId: 7,
            episodeNumber: 1,
        })
        expect(useQueueStore.getState().playlistQueue).toHaveLength(0)

        useQueueStore.getState().addToQueue({
            id: 7,
            title: "Broly",
            playableUrl: "/movies/broly.mkv",
            mediaId: 7,
            episodeNumber: 1,
        })
        useQueueStore.getState().addToQueue({
            id: "/movies/broly.mkv",
            title: "Broly",
            subtitle: "Película",
            playableUrl: "/movies/broly.mkv",
            thumbnail: "poster.jpg",
            mediaId: 7,
            malId: 36946,
            mediaFormat: "MOVIE",
        }, { openSidebar: false })

        const q = useQueueStore.getState().playlistQueue
        expect(q).toHaveLength(1)
        expect(q[0]).toMatchObject({
            id: 7,
            subtitle: "Película",
            thumbnail: "poster.jpg",
            malId: 36946,
            mediaFormat: "MOVIE",
            episodeNumber: 1,
        })
    })

    it("resolveMovieEpisodeNumber normaliza MOVIE a 1 y pickPlayableLocalFile omite rutas vacías", () => {
        expect(resolveMovieEpisodeNumber("MOVIE", { metadata: { episode: 0 }, parsedInfo: { episode: "13" } })).toBe(1)
        expect(resolveMovieEpisodeNumber("OVA", { metadata: { episode: 2 }, parsedInfo: { episode: "1" } })).toBe(2)
        expect(resolveMovieEpisodeNumber("SPECIAL", { parsedInfo: { episode: "abc" } })).toBe(1)
        expect(pickPlayableLocalFile([{ path: "" }, { path: "/movies/broly.mkv" }])).toEqual({ path: "/movies/broly.mkv" })
    })
})

describe("queue-store índice, reproducción y persistencia", () => {
    const items: PlaylistItem[] = [1, 2, 3].map((n) => ({
        id: `/v/${n}.mp4`,
        title: `Ep ${n}`,
        playableUrl: `/v/${n}.mp4`,
        mediaId: 10,
        episodeNumber: n,
    }))

    it("syncQueueIndex actualiza currentQueueIndex sin abrir activeQueuePlayItem", () => {
        resetStores()
        useQueueStore.setState({ playlistQueue: items, currentQueueIndex: 0, activeQueuePlayItem: null })
        useQueueStore.getState().syncQueueIndex(2)
        expect(useQueueStore.getState().currentQueueIndex).toBe(2)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()

        useQueueStore.getState().syncQueueIndex(99)
        expect(useQueueStore.getState().currentQueueIndex).toBe(-1)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()
    })

    it("setCurrentQueueIndex normaliza índices fuera de rango a -1", () => {
        resetStores()
        useQueueStore.setState({ playlistQueue: items, currentQueueIndex: 0 })
        useQueueStore.getState().setCurrentQueueIndex(10)
        expect(useQueueStore.getState().currentQueueIndex).toBe(-1)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()
    })

    it("reordenar, quitar o mezclar en cola en reposo no lanza el reproductor", () => {
        resetStores()
        useQueueStore.setState({ playlistQueue: items, currentQueueIndex: 1, activeQueuePlayItem: null })

        useQueueStore.getState().moveQueueItem(1, 0)
        expect(useQueueStore.getState().currentQueueIndex).toBe(0)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()

        useQueueStore.getState().moveQueueItem(0, 2)
        expect(useQueueStore.getState().currentQueueIndex).toBe(2)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()

        useQueueStore.getState().removeFromQueue(0)
        expect(useQueueStore.getState().currentQueueIndex).toBe(1)
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()

        useQueueStore.getState().shuffleQueue()
        expect(useQueueStore.getState().activeQueuePlayItem).toBeNull()
    })

    it("playPrevious no salta a playlistQueue si activeQueuePlayItem está fuera de la cola (currentQueueIndex === -1)", () => {
        resetStores()
        const standalone: PlaylistItem = {
            id: "/standalone/broly.mkv",
            title: "Broly",
            playableUrl: "/standalone/broly.mkv",
            mediaId: 99,
            episodeNumber: 1,
        }
        useQueueStore.setState({
            playlistQueue: items,
            currentQueueIndex: -1,
            activeQueuePlayItem: standalone,
            queueRepeatMode: "all",
        })
        useQueueStore.getState().playPrevious()
        expect(useQueueStore.getState().currentQueueIndex).toBe(-1)
        expect(useQueueStore.getState().activeQueuePlayItem).toEqual(standalone)
    })

    it("shuffleQueue y moveQueueItem conservan activeQueuePlayItem cuando el ítem activo está fuera de la cola", () => {
        resetStores()
        const standalone: PlaylistItem = {
            id: "/standalone/super-hero.mkv",
            title: "Super Hero",
            playableUrl: "/standalone/super-hero.mkv",
            mediaId: 101,
            episodeNumber: 1,
        }
        useQueueStore.setState({
            playlistQueue: items,
            currentQueueIndex: -1,
            activeQueuePlayItem: standalone,
        })

        useQueueStore.getState().moveQueueItem(0, 2)
        expect(useQueueStore.getState().currentQueueIndex).toBe(-1)
        expect(useQueueStore.getState().activeQueuePlayItem).toEqual(standalone)
        expect(useQueueStore.getState().playlistQueue.map((i) => i.episodeNumber)).toEqual([2, 3, 1])

        useQueueStore.getState().shuffleQueue()
        expect(useQueueStore.getState().currentQueueIndex).toBe(-1)
        expect(useQueueStore.getState().activeQueuePlayItem).toEqual(standalone)
        expect(useQueueStore.getState().playlistQueue).toHaveLength(3)
    })

    it("partialize no apunta al ítem 49 cuando el índice superaba el tope de 50 y merge sanea la carga", () => {
        resetStores()
        const sixty: PlaylistItem[] = Array.from({ length: 60 }, (_, i) => ({
            id: `/v/${i}.mp4`,
            title: `Ep ${i}`,
            playableUrl: `/v/${i}.mp4`,
            mediaId: 10,
            episodeNumber: i + 1,
        }))
        useQueueStore.setState({ playlistQueue: sixty, currentQueueIndex: 55, activeQueuePlayItem: sixty[55] })
        const raw = localStorage.getItem("kamehouse-queue-settings")
        if (!raw) throw new Error("Falta el estado persistido en localStorage")
        const parsed = JSON.parse(raw)
        expect(parsed.state.playlistQueue).toHaveLength(50)
        expect(parsed.state.currentQueueIndex).toBe(-1)
    })
})

describe("reconcileMediaIds y buildQueueMediaIdRemap (PKs internas obsoletas)", () => {
    it("repara mediaId=28 -> 12697 en playlistQueue y activeQueuePlayItem, completa malId/format y persiste en localStorage", () => {
        resetStores()
        const stalePathItem: PlaylistItem = {
            id: "/dbgt/34.mkv",
            title: "Dragon Ball GT",
            subtitle: "Episodio 34",
            playableUrl: "/dbgt/34.mkv",
            mediaId: 28,
            episodeNumber: 34,
            malId: null,
        }
        const staleNumericIdItem: PlaylistItem = {
            id: 28,
            title: "Dragon Ball GT",
            subtitle: "Episodio 35",
            playableUrl: "/dbgt/35.mkv",
            mediaId: 28,
            episodeNumber: 35,
        }
        const validItem: PlaylistItem = {
            id: "/dbz/01.mkv",
            title: "Dragon Ball Z",
            playableUrl: "/dbz/01.mkv",
            mediaId: 12971,
            episodeNumber: 1,
            malId: 813,
            mediaFormat: "TV",
        }
        const unlinkedItem: PlaylistItem = {
            id: "unlinked-1",
            title: "Sin vincular",
            playableUrl: "/misc/video.mkv",
            mediaId: 0,
            episodeNumber: 1,
            malId: null,
        }

        useQueueStore.setState({
            playlistQueue: [stalePathItem, staleNumericIdItem, validItem, unlinkedItem],
            currentQueueIndex: 0,
            activeQueuePlayItem: stalePathItem,
        })

        const entries = [
            { mediaId: 12697, media: { id: 28, idMal: 225, format: "TV" } },
            { mediaId: 12971, media: { id: 14, idMal: 813, format: "TV" } },
        ]

        useQueueStore.getState().reconcileMediaIds(entries)

        const state = useQueueStore.getState()
        expect(state.playlistQueue[0]).toEqual({
            ...stalePathItem,
            id: "/dbgt/34.mkv",
            mediaId: 12697,
            malId: 225,
            mediaFormat: "TV",
        })
        expect(state.playlistQueue[1]).toEqual({
            ...staleNumericIdItem,
            id: 12697,
            mediaId: 12697,
            malId: 225,
            mediaFormat: "TV",
        })
        expect(state.playlistQueue[2]).toBe(validItem)
        expect(state.playlistQueue[3]).toBe(unlinkedItem)
        expect(state.activeQueuePlayItem).toEqual({
            ...stalePathItem,
            id: "/dbgt/34.mkv",
            mediaId: 12697,
            malId: 225,
            mediaFormat: "TV",
        })

        const raw = localStorage.getItem("kamehouse-queue-settings")
        if (!raw) throw new Error("Falta el estado persistido en localStorage")
        const persisted = JSON.parse(raw)
        expect(persisted.state.playlistQueue[0].mediaId).toBe(12697)
        expect(persisted.state.playlistQueue[0].malId).toBe(225)

        // Idempotencia: una segunda llamada no modifica referencias
        const prevQueue = state.playlistQueue
        const prevActive = state.activeQueuePlayItem
        useQueueStore.getState().reconcileMediaIds(entries)
        expect(useQueueStore.getState().playlistQueue).toBe(prevQueue)
        expect(useQueueStore.getState().activeQueuePlayItem).toBe(prevActive)
    })

    it("no remapea un mediaId que es un entry.mediaId público válido aunque coincida con el media.id interno de otra entrada", () => {
        resetStores()
        const entries = [
            { mediaId: 12697, media: { id: 28, idMal: 225, format: "TV" } },
            { mediaId: 28, media: { id: 99, idMal: 500, format: "MOVIE" } },
        ]

        const remap = buildQueueMediaIdRemap(entries)
        expect(remap.has(28)).toBe(false)
        expect(remap.get(99)).toEqual({ mediaId: 28, malId: 500, mediaFormat: "MOVIE" })

        const item: PlaylistItem = {
            id: 28,
            title: "Película con mediaId público 28",
            playableUrl: "/movies/28.mkv",
            mediaId: 28,
            episodeNumber: 1,
            malId: 500,
        }
        useQueueStore.setState({
            playlistQueue: [item],
            currentQueueIndex: 0,
            activeQueuePlayItem: item,
        })

        useQueueStore.getState().reconcileMediaIds(entries)
        expect(useQueueStore.getState().playlistQueue[0]).toBe(item)
        expect(useQueueStore.getState().activeQueuePlayItem).toBe(item)
    })

    it("no remapea si el mismo media.id interno apunta a dos entry.mediaId públicos distintos (ambiguo)", () => {
        const entries = [
            { mediaId: 12697, media: { id: 28, idMal: 225, format: "TV" } },
            { mediaId: 99999, media: { id: 28, idMal: 111, format: "TV" } },
        ]
        const remap = buildQueueMediaIdRemap(entries)
        expect(remap.size).toBe(0)
    })

    it("tolera entradas repetidas en múltiples listas de la colección si apuntan al mismo mediaId público y usa myanimelistId como fallback", () => {
        const entries = [
            { mediaId: 12697, media: { id: 28, myanimelistId: 225, format: "TV" } },
            { mediaId: 12697, media: { id: 28, format: "TV" } },
        ]
        const remap = buildQueueMediaIdRemap(entries)
        expect(remap.get(28)).toEqual({ mediaId: 12697, malId: 225, mediaFormat: "TV" })

        const existingMal: PlaylistItem = {
            id: "/dbgt/34.mkv",
            title: "DBGT",
            playableUrl: "/dbgt/34.mkv",
            mediaId: 28,
            episodeNumber: 34,
            malId: 999,
        }
        expect(reconcilePlaylistItem(existingMal, remap)).toMatchObject({
            mediaId: 12697,
            malId: 999,
            mediaFormat: "TV",
        })
    })
})
