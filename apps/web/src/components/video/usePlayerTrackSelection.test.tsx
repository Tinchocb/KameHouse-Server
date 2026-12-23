import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type React from "react"
import type Hls from "hls.js"
import { usePlayerStore } from "@/lib/store"
import type { AudioTrack, SubtitleTrack } from "@/components/ui/track-types"
import { usePlayerTrackSelection } from "./usePlayerTrackSelection"

// El perfil de audio por serie viene del servidor: aquí no interesa.
vi.mock("@/api/hooks/media_audio.hooks", () => ({
    useMediaAudioProfiles: () => ({ isPending: false, data: [] }),
}))

const originalAudioTracksDescriptor = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "audioTracks")

afterEach(() => {
    cleanup() // desmontar antes de reiniciar el store: evita updates fuera de act
    vi.useRealTimers()
    if (originalAudioTracksDescriptor) {
        Object.defineProperty(HTMLMediaElement.prototype, "audioTracks", originalAudioTracksDescriptor)
    } else {
        delete (HTMLMediaElement.prototype as { audioTracks?: unknown }).audioTracks
    }
    usePlayerStore.setState(usePlayerStore.getInitialState(), true)
    localStorage.removeItem("kamehouse-player-settings")
})

function renderSelection() {
    const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>
    const hlsRef = { current: null } as React.RefObject<Hls | null>
    return renderHook(() => usePlayerTrackSelection({
        videoRef,
        hlsRef,
        playableUrl: "/video",
        mediaId: 1,
        onAudioStreamSwitch: vi.fn(),
    }))
}

const spanish: SubtitleTrack = { index: 0, language: "spa", title: "Español", codec: "ass" }

describe("usePlayerTrackSelection: idioma preferido de subtítulos", () => {
    it("recuerda el idioma de la pista que elige el usuario", () => {
        usePlayerStore.getState().setPreferredSubtitleLang("eng")
        const { result } = renderSelection()

        act(() => result.current.onSelectSubtitle(spanish))

        expect(usePlayerStore.getState().preferredSubtitleLang).toBe("spa")
    })

    it.each(["und", "UND", "unknown", ""])(
        'una pista con idioma "%s" no pisa la preferencia, pero sí activa los subtítulos',
        (language) => {
            usePlayerStore.getState().setPreferredSubtitleLang("spa")
            usePlayerStore.getState().setSubtitlesEnabled(false)
            const { result } = renderSelection()

            act(() => result.current.onSelectSubtitle({ index: 1, language, title: "", codec: "ass" }))

            expect(usePlayerStore.getState().preferredSubtitleLang).toBe("spa")
            expect(usePlayerStore.getState().subtitlesEnabled).toBe(true)
            expect(result.current.activeSubtitleIndex).toBe(1)
        },
    )

    it("la auto-selección nunca cambia la preferencia", () => {
        usePlayerStore.getState().setPreferredSubtitleLang("eng")
        const { result } = renderSelection()

        act(() => result.current.onSelectSubtitle(spanish, { auto: true }))

        expect(usePlayerStore.getState().preferredSubtitleLang).toBe("eng")
        expect(result.current.activeSubtitleIndex).toBe(0)
    })

    it("usa el índice secuencial de hls.subtitleTracks (hlsId) y no el índice absoluto del contenedor", () => {
        const hls = {
            audioTrack: 0,
            subtitleTrack: -1,
            subtitleTracks: [
                { id: 4, lang: "eng", name: "English" },
                { id: 7, lang: "spa", name: "Español" },
            ],
        } as unknown as Hls
        const hlsRef = { current: hls } as React.RefObject<Hls | null>
        const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>

        const { result } = renderHook(() =>
            usePlayerTrackSelection({
                videoRef,
                hlsRef,
                playableUrl: "/video.m3u8",
                mediaId: 1,
                streamType: "transcode",
                onAudioStreamSwitch: vi.fn(),
            }),
        )

        // Con hlsId explícito usa la posición secuencial (1), no index (7)
        act(() => result.current.onSelectSubtitle({ index: 7, hlsId: 1, language: "spa", title: "Español", codec: "webvtt" }))
        expect(hls.subtitleTrack).toBe(1)
        expect(result.current.activeSubtitleIndex).toBe(7)

        // Subtítulo externo (index >= 1000) que no está en el manifiesto HLS deja subtitleTrack en -1
        act(() => result.current.onSelectSubtitle({ index: 1000, language: "spa", title: "Externo", codec: "ass" }))
        expect(hls.subtitleTrack).toBe(-1)
        expect(result.current.activeSubtitleIndex).toBe(1000)
    })
})

describe("usePlayerTrackSelection: transiciones de episodio en modo maratón", () => {
    const HAVE_NOTHING = HTMLMediaElement.HAVE_NOTHING ?? 0
    const HAVE_METADATA = HTMLMediaElement.HAVE_METADATA ?? 1
    const HAVE_ENOUGH_DATA = HTMLMediaElement.HAVE_ENOUGH_DATA ?? 4

    function makeNativeAudioVideo(readyState: number, initialEnabledIndex: number) {
        const video = document.createElement("video")
        Object.defineProperty(video, "readyState", { value: readyState, configurable: true, writable: true })
        const track0 = { enabled: initialEnabledIndex === 0 }
        const track1 = { enabled: initialEnabledIndex === 1 }
        const populatedList = {
            length: 2,
            0: track0,
            1: track1,
        }
        const emptyList = { length: 0 }
        Object.defineProperty(HTMLMediaElement.prototype, "audioTracks", {
            value: undefined,
            configurable: true,
        })
        Object.defineProperty(video, "audioTracks", {
            value: readyState < HAVE_METADATA ? emptyList : populatedList,
            configurable: true,
            writable: true,
        })
        const populateMetadata = () => {
            Object.defineProperty(video, "readyState", { value: HAVE_METADATA, configurable: true, writable: true })
            Object.defineProperty(video, "audioTracks", { value: populatedList, configurable: true, writable: true })
        }
        return { video, track0, track1, populateMetadata }
    }

    it("re-aplica la preferencia de audio en HLS cuando el siguiente episodio tiene exactamente las mismas pistas", () => {
        usePlayerStore.getState().setPreferredAudioProfile("latino")

        const hls = { audioTrack: 0, subtitleTrack: -1 } as unknown as Hls
        const hlsRef = { current: hls } as React.RefObject<Hls | null>
        const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>

        const tracks: AudioTrack[] = [
            { index: 0, hlsId: 0, language: "jpn", title: "Japanese", codec: "aac", default: true },
            { index: 1, hlsId: 1, language: "spa", title: "Español Latino", codec: "aac" },
        ]

        const { result, rerender } = renderHook(
            ({ playableUrl }) =>
                usePlayerTrackSelection({
                    videoRef,
                    hlsRef,
                    playableUrl,
                    mediaId: 1,
                    streamType: "transcode",
                    onAudioStreamSwitch: vi.fn(),
                }),
            { initialProps: { playableUrl: "/ep1.m3u8" } },
        )

        act(() => {
            result.current.setAudioTracks(tracks)
        })
        expect(hls.audioTrack).toBe(1)
        expect(result.current.activeAudioIndex).toBe(1)

        // Simula el avance al siguiente episodio en maratón: cambia playableUrl y hls vuelve a pista 0 por defecto
        hls.audioTrack = 0
        rerender({ playableUrl: "/ep2.m3u8" })
        expect(result.current.activeAudioIndex).toBe(0)

        act(() => {
            result.current.setAudioTracks([...tracks])
        })

        expect(hls.audioTrack).toBe(1)
        expect(result.current.activeAudioIndex).toBe(1)
    })

    it("re-aplica la pista nativa en Direct Play tras loadedmetadata al pasar al siguiente episodio con pistas idénticas", () => {
        usePlayerStore.getState().setPreferredAudioProfile("latino")

        const ep1 = makeNativeAudioVideo(HAVE_ENOUGH_DATA, 0)
        const videoRef = { current: ep1.video } as React.RefObject<HTMLVideoElement | null>
        const hlsRef = { current: null } as React.RefObject<Hls | null>

        const tracks: AudioTrack[] = [
            { index: 0, language: "jpn", title: "Japanese", codec: "aac", default: true },
            { index: 1, language: "spa", title: "Español Latino", codec: "aac" },
        ]

        const { result, rerender } = renderHook(
            ({ playableUrl }) =>
                usePlayerTrackSelection({
                    videoRef,
                    hlsRef,
                    playableUrl,
                    mediaId: 1,
                    streamType: "direct",
                    onAudioStreamSwitch: vi.fn(),
                }),
            { initialProps: { playableUrl: "/ep1.mkv" } },
        )

        act(() => {
            result.current.setAudioTracks(tracks)
        })
        expect(ep1.track0.enabled).toBe(false)
        expect(ep1.track1.enabled).toBe(true)

        // Siguiente episodio: aún no cargó metadatos (readyState = HAVE_NOTHING) y la pista nativa arranca en 0
        const ep2 = makeNativeAudioVideo(HAVE_NOTHING, 0)
        videoRef.current = ep2.video
        rerender({ playableUrl: "/ep2.mkv" })

        act(() => {
            result.current.setAudioTracks([...tracks])
        })
        // Antes de loadedmetadata todavía no se pudo habilitar
        expect(ep2.track1.enabled).toBe(false)

        act(() => {
            ep2.populateMetadata()
            ep2.video.dispatchEvent(new Event("loadedmetadata"))
        })

        expect(ep2.track0.enabled).toBe(false)
        expect(ep2.track1.enabled).toBe(true)
        expect(result.current.activeAudioIndex).toBe(1)
    })

    it("aplica la pista preferida en índice 0 aunque activeAudioIndex inicial sea 0 y el contenedor venga en índice 1", () => {
        usePlayerStore.getState().setPreferredAudioProfile("latino")

        const hls = { audioTrack: 1, subtitleTrack: -1 } as unknown as Hls
        const hlsRef = { current: hls } as React.RefObject<Hls | null>
        const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>

        const tracks: AudioTrack[] = [
            { index: 0, hlsId: 0, language: "spa", title: "Español Latino", codec: "aac" },
            { index: 1, hlsId: 1, language: "jpn", title: "Japanese", codec: "aac", default: true },
        ]

        const { result } = renderHook(() =>
            usePlayerTrackSelection({
                videoRef,
                hlsRef,
                playableUrl: "/ep1.m3u8",
                mediaId: 1,
                streamType: "transcode",
                onAudioStreamSwitch: vi.fn(),
            }),
        )

        act(() => {
            result.current.setAudioTracks(tracks)
        })

        expect(hls.audioTrack).toBe(0)
        expect(result.current.activeAudioIndex).toBe(0)
    })

    it("espera a que la auto-selección de audio asiente antes de resolver los subtítulos (doblado → desactivados)", () => {
        vi.useFakeTimers()
        usePlayerStore.getState().setPreferredAudioProfile("latino")
        usePlayerStore.getState().setSubtitlesEnabled(true)
        usePlayerStore.getState().setAutoDisableSubtitlesWhenDubbed(true)
        usePlayerStore.getState().setPreferredSubtitleLang("spa")

        const hls = { audioTrack: 0, subtitleTrack: -1 } as unknown as Hls
        const hlsRef = { current: hls } as React.RefObject<Hls | null>
        const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>

        const audioTracks: AudioTrack[] = [
            { index: 0, hlsId: 0, language: "jpn", title: "Japanese", codec: "aac", default: true },
            { index: 1, hlsId: 1, language: "spa", title: "Español Latino", codec: "aac" },
        ]
        const subtitleTracks: SubtitleTrack[] = [
            { index: 0, language: "spa", title: "Español", codec: "ass" },
        ]

        const { result, rerender } = renderHook(
            ({ playableUrl }) =>
                usePlayerTrackSelection({
                    videoRef,
                    hlsRef,
                    playableUrl,
                    mediaId: 1,
                    streamType: "transcode",
                    onAudioStreamSwitch: vi.fn(),
                }),
            { initialProps: { playableUrl: "/ep1.m3u8" } },
        )

        act(() => {
            result.current.setAudioTracks(audioTracks)
            result.current.setSubtitleTracks(subtitleTracks)
        })
        act(() => {
            vi.runAllTimers()
        })
        expect(result.current.activeAudioIndex).toBe(1)
        expect(result.current.activeSubtitleIndex).toBeNull()

        // Avance a ep 2 con exactamente las mismas pistas en el mismo commit
        hls.audioTrack = 0
        rerender({ playableUrl: "/ep2.m3u8" })

        act(() => {
            result.current.setAudioTracks([...audioTracks])
            result.current.setSubtitleTracks([...subtitleTracks])
        })
        act(() => {
            vi.runAllTimers()
        })

        expect(result.current.activeAudioIndex).toBe(1)
        expect(result.current.activeSubtitleIndex).toBeNull()
    })

    it("espera a que la auto-selección de audio asiente antes de resolver los subtítulos (japonés → activados)", () => {
        vi.useFakeTimers()
        usePlayerStore.getState().setPreferredAudioProfile("japanese")
        usePlayerStore.getState().setSubtitlesEnabled(true)
        usePlayerStore.getState().setAutoDisableSubtitlesWhenDubbed(true)
        usePlayerStore.getState().setPreferredSubtitleLang("spa")

        const hls = { audioTrack: 0, subtitleTrack: -1 } as unknown as Hls
        const hlsRef = { current: hls } as React.RefObject<Hls | null>
        const videoRef = { current: null } as React.RefObject<HTMLVideoElement | null>

        const audioTracks: AudioTrack[] = [
            { index: 0, hlsId: 0, language: "spa", title: "Español Latino", codec: "aac", default: true },
            { index: 1, hlsId: 1, language: "jpn", title: "Japanese", codec: "aac" },
        ]
        const subtitleTracks: SubtitleTrack[] = [
            { index: 0, language: "spa", title: "Español", codec: "ass" },
        ]

        const { result, rerender } = renderHook(
            ({ playableUrl }) =>
                usePlayerTrackSelection({
                    videoRef,
                    hlsRef,
                    playableUrl,
                    mediaId: 1,
                    streamType: "transcode",
                    onAudioStreamSwitch: vi.fn(),
                }),
            { initialProps: { playableUrl: "/ep1.m3u8" } },
        )

        act(() => {
            result.current.setAudioTracks(audioTracks)
            result.current.setSubtitleTracks(subtitleTracks)
        })
        act(() => {
            vi.runAllTimers()
        })
        expect(result.current.activeAudioIndex).toBe(1)
        expect(result.current.activeSubtitleIndex).toBe(0)

        // Avance a ep 2 con exactamente las mismas pistas
        hls.audioTrack = 0
        rerender({ playableUrl: "/ep2.m3u8" })

        act(() => {
            result.current.setAudioTracks([...audioTracks])
            result.current.setSubtitleTracks([...subtitleTracks])
        })
        act(() => {
            vi.runAllTimers()
        })

        expect(result.current.activeAudioIndex).toBe(1)
        expect(result.current.activeSubtitleIndex).toBe(0)
    })

    it("elimina el listener loadedmetadata pendiente si cambia playableUrl antes de dispararse", () => {
        usePlayerStore.getState().setPreferredAudioProfile("latino")

        const ep1 = makeNativeAudioVideo(HAVE_NOTHING, 0)
        const videoRef = { current: ep1.video } as React.RefObject<HTMLVideoElement | null>
        const hlsRef = { current: null } as React.RefObject<Hls | null>

        const tracks: AudioTrack[] = [
            { index: 0, language: "jpn", title: "Japanese", codec: "aac", default: true },
            { index: 1, language: "spa", title: "Español Latino", codec: "aac" },
        ]

        const { result, rerender } = renderHook(
            ({ playableUrl }) =>
                usePlayerTrackSelection({
                    videoRef,
                    hlsRef,
                    playableUrl,
                    mediaId: 1,
                    streamType: "direct",
                    onAudioStreamSwitch: vi.fn(),
                }),
            { initialProps: { playableUrl: "/ep1.mkv" } },
        )

        act(() => {
            result.current.setAudioTracks(tracks)
        })

        // Cambia playableUrl antes de que el <video> del episodio 1 dispare loadedmetadata
        rerender({ playableUrl: "/ep2.mkv" })

        act(() => {
            ep1.populateMetadata()
            ep1.video.dispatchEvent(new Event("loadedmetadata"))
        })

        // El listener obsoleto del episodio 1 fue removido y no toca las pistas nativas
        expect(ep1.track0.enabled).toBe(true)
        expect(ep1.track1.enabled).toBe(false)
    })
})
