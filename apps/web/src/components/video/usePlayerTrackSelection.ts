'use no memo'
import { useCallback, useEffect, useRef, useState } from "react"
import type Hls from "hls.js"
import { useShallow } from "zustand/react/shallow"
import { useMediaAudioProfiles } from "@/api/hooks/media_audio.hooks"
import { usePlayerStore } from "@/lib/store"
import type { AudioTrack, SubtitleTrack } from "@/components/ui/track-types"
import type { PlayerCoreProps } from "./player-core.types"
import {
    computeAudioTracksKey,
    computeSubtitleTracksKey,
    effectiveAudioProfile,
    languageFamily,
    matchPendingAudioTrack,
    matchPreferredAudioTrack,
    resolveAutoSubtitleTarget,
    resolveNativeAudioTrackPosition,
} from "./track-selection"
import { isAudioCodecNativelyPlayable, supportsNativeAudioTracks } from "./client-capabilities"

type VideoWithAudioTracks = HTMLVideoElement & { audioTracks?: AudioTrackList }

/**
 * Cambia de pista con la API nativa (direct play, sin reconstruir el stream).
 * Devuelve false si el motor no la soporta o la pista no está en la lista nativa.
 */
function enableNativeAudioTrack(video: VideoWithAudioTracks, tracks: AudioTrack[], track: AudioTrack): boolean {
    const native = video.audioTracks
    if (!native || native.length === 0) return false
    const pos = resolveNativeAudioTrackPosition(tracks, track, native.length, isAudioCodecNativelyPlayable)
    if (pos < 0) return false
    let alreadySelected = Boolean(native[pos].enabled)
    if (alreadySelected) {
        for (let i = 0; i < native.length; i++) {
            if (i !== pos && native[i].enabled) {
                alreadySelected = false
                break
            }
        }
    }
    if (alreadySelected) return true
    // Primero habilitar la nueva y después apagar el resto: nunca queda un
    // instante sin pista activa (Chromium reinicia el audio en cada cambio).
    native[pos].enabled = true
    for (let i = 0; i < native.length; i++) {
        if (i !== pos) native[i].enabled = false
    }
    return true
}

interface UsePlayerTrackSelectionProps {
    videoRef: React.RefObject<HTMLVideoElement | null>
    hlsRef: React.RefObject<Hls | null>
    playableUrl: string
    mediaId?: number | null
    streamType?: PlayerCoreProps["streamType"]
    onRequestStreamTypeChange?: PlayerCoreProps["onRequestStreamTypeChange"]
    /** La pista de audio forzó un direct → transcode; `resumeAt` es la posición a retomar. */
    onAudioStreamSwitch: (resumeAt: number | null) => void
}

/**
 * Pistas de audio/subtítulos: estado, selección manual y auto-selección por
 * preferencias (una sola vez por lista de pistas, para no pisar la elección
 * manual del usuario).
 */
export function usePlayerTrackSelection({
    videoRef,
    hlsRef,
    playableUrl,
    mediaId,
    streamType,
    onRequestStreamTypeChange,
    onAudioStreamSwitch,
}: UsePlayerTrackSelectionProps) {
    const [audioTracks, setAudioTracks] = useState<AudioTrack[]>([])
    const [activeAudioIndex, setActiveAudioIndex] = useState(0)
    const [subtitleTracks, setSubtitleTracks] = useState<SubtitleTrack[]>([])
    const [activeSubtitleIndex, setActiveSubtitleIndex] = useState<number | null>(null)

    const {
        preferredAudioProfile,
        preferredAudioLang,
        setPreferredAudioLang,
        preferredAudioTrackIndexMap,
        setPreferredAudioTrackIndexMap,
        preferredSubtitleLang,
        setPreferredSubtitleLang,
        subtitlesEnabled,
        setSubtitlesEnabled,
        autoDisableSubtitlesWhenDubbed,
    } = usePlayerStore(
        useShallow(state => ({
            preferredAudioProfile: state.preferredAudioProfile,
            preferredAudioLang: state.preferredAudioLang,
            setPreferredAudioLang: state.setPreferredAudioLang,
            preferredAudioTrackIndexMap: state.preferredAudioTrackIndex,
            setPreferredAudioTrackIndexMap: state.setPreferredAudioTrackIndex,
            preferredSubtitleLang: state.preferredSubtitleLang,
            setPreferredSubtitleLang: state.setPreferredSubtitleLang,
            subtitlesEnabled: state.subtitlesEnabled,
            setSubtitlesEnabled: state.setSubtitlesEnabled,
            autoDisableSubtitlesWhenDubbed: state.autoDisableSubtitlesWhenDubbed,
        }))
    )

    const preferredAudioTrackIndex = mediaId ? (preferredAudioTrackIndexMap[mediaId] ?? -1) : -1
    // Perfil propio de la serie (p. ej. Daima: japonés), guardado en el servidor. Si el
    // usuario ya eligió una pista en esta serie, esa elección manda ("auto").
    const audioProfilesQuery = useMediaAudioProfiles()
    const audioProfilesReady = !audioProfilesQuery.isPending
    const seriesAudioProfile = mediaId
        ? audioProfilesQuery.data?.find(p => p.mediaId === mediaId)?.audioProfile
        : undefined
    const audioProfile = effectiveAudioProfile({
        globalProfile: preferredAudioProfile,
        seriesProfile: seriesAudioProfile,
        rememberedTrackIndex: preferredAudioTrackIndex,
    })
    const setPreferredAudioTrackIndex = useCallback((index: number) => {
        if (mediaId) setPreferredAudioTrackIndexMap(mediaId, index)
    }, [mediaId, setPreferredAudioTrackIndexMap])

    // Nuevo episodio o URL distinta: las pistas del stream anterior ya no aplican.
    // Reset en render (no en un setTimeout de efecto): usePlayerHls siembra las
    // pistas del backend en un efecto del mismo commit, y el timer las vaciaba
    // después — en direct play (URL + mediaInfo juntos) el menú quedaba sin pistas.
    const [tracksUrl, setTracksUrl] = useState(playableUrl)
    if (tracksUrl !== playableUrl) {
        setTracksUrl(playableUrl)
        setAudioTracks([])
        setSubtitleTracks([])
        setActiveAudioIndex(0)
        setActiveSubtitleIndex(null)
    }

    // Selección de audio pendiente tras un cambio de stream (direct → transcode):
    // se aplica cuando llega la nueva lista de pistas HLS.
    const pendingAudioSelectionRef = useRef<AudioTrack | null>(null)
    const pendingMetadataCleanupRef = useRef<(() => void) | null>(null)
    const awaitingAudioIndexRef = useRef<number | null>(null)

    useEffect(() => {
        awaitingAudioIndexRef.current = null
        pendingMetadataCleanupRef.current?.()
        pendingMetadataCleanupRef.current = null
        return () => {
            pendingMetadataCleanupRef.current?.()
            pendingMetadataCleanupRef.current = null
        }
    }, [playableUrl])

    // Lista vigente para mapear pistas nativas dentro de applyAudioTrack sin
    // re-crear el callback en cada cambio de pistas.
    const audioTracksRef = useRef(audioTracks)
    useEffect(() => {
        audioTracksRef.current = audioTracks
    }, [audioTracks])

    // opts.auto === true → selección automática (preferencia): nunca forzar transcode.
    // Sin opts (o auto === false) → selección manual del usuario.
    const applyAudioTrack = useCallback((track: AudioTrack, opts?: { auto?: boolean }): boolean => {
        pendingMetadataCleanupRef.current?.()
        pendingMetadataCleanupRef.current = null
        const isAuto = opts?.auto === true
        const hls = hlsRef.current
        if (hls) {
            // Use hlsId (hls.js sequential manifest position) for hls.audioTrack.
            // `track.index` is the ABSOLUTE container index (used in backend URIs);
            // hls.js expects the positional id within its own audioTracks list.
            // hlsId is set during AUDIO_TRACKS_UPDATED merging; fall back to index
            // only when hlsId is not available (e.g. backend-only fallback list).
            const targetHlsId = track.hlsId ?? track.index
            if (hls.audioTrack !== targetHlsId) {
                // eslint-disable-next-line react-compiler/react-compiler -- instancia hls.js vía ref (hook con use no memo)
                hls.audioTrack = targetHlsId
            }
        } else if (videoRef.current && enableNativeAudioTrack(videoRef.current, audioTracksRef.current, track)) {
            // Direct play con pistas nativas (app de escritorio, flag AudioVideoTracks):
            // cambio instantáneo, sin transcode.
        } else if (
            videoRef.current && supportsNativeAudioTracks() &&
            videoRef.current.readyState < (HTMLMediaElement.HAVE_METADATA ?? 1) &&
            isAudioCodecNativelyPlayable(track.codec)
        ) {
            // La auto-selección llega antes que los metadatos: la lista nativa aún
            // está vacía. Aplicar el cambio apenas cargue, en vez de descartarlo.
            const video = videoRef.current
            const onLoadedMetadata = () => {
                pendingMetadataCleanupRef.current = null
                enableNativeAudioTrack(video, audioTracksRef.current, track)
            }
            video.addEventListener("loadedmetadata", onLoadedMetadata, { once: true })
            pendingMetadataCleanupRef.current = () => {
                video.removeEventListener("loadedmetadata", onLoadedMetadata)
            }
        } else if (streamType === "direct" || streamType === "local") {
            // Chromium/WebView2 no soporta la API nativa de audioTracks en direct play.
            if (isAuto) {
                // Auto-selección: solo persistir la preferencia de idioma y mantener
                // direct play con la pista por defecto. No disparar transcode.
                if (track.language && track.language.toLowerCase() !== "und") {
                    setPreferredAudioLang(track.language)
                }
                return false
            } else if (onRequestStreamTypeChange) {
                // Selección manual explícita del usuario. Chromium/WebView2 no puede
                // cambiar de pista sin reconstruir el stream, así que forzamos el salto a
                // HLS transcode aunque el toggle global esté apagado: force:true permite al
                // backend inicializar el transcoder on-demand. Para fuentes H264 el video se
                // copia (-c:v copy) y solo se re-encodea el audio a AAC, así que es barato.
                pendingAudioSelectionRef.current = track
                onAudioStreamSwitch(videoRef.current?.currentTime ?? null)
                onRequestStreamTypeChange("transcode", { force: true })
            }
        }
        setActiveAudioIndex(track.index)
        if (!isAuto) {
            // Guardar el índice como fallback persistido, ideal para "und".
            setPreferredAudioTrackIndex(track.index)
            // "und" (unlabeled track, común en MKVs de anime) no identifica un idioma:
            // persistirlo hacía que en el siguiente episodio se auto-seleccionara la
            // PRIMERA pista sin etiqueta (normalmente japonés) en vez de la elegida.
            if (track.language && track.language.toLowerCase() !== "und") {
                setPreferredAudioLang(track.language)
            }
        }
        return true
    }, [hlsRef, videoRef, setPreferredAudioLang, setPreferredAudioTrackIndex, onRequestStreamTypeChange, onAudioStreamSwitch, streamType])

    const onSelectAudio = useCallback((track: AudioTrack, opts?: { auto?: boolean }) => {
        applyAudioTrack(track, opts)
    }, [applyAudioTrack])

    const onSelectSubtitle = useCallback((track: SubtitleTrack | null, opts?: { auto?: boolean }) => {
        const isAuto = opts?.auto === true
        const hls = hlsRef.current
        if (track === null) {
            setActiveSubtitleIndex(null)
            if (!isAuto) setSubtitlesEnabled(false)
            if (hls) hls.subtitleTrack = -1
        } else {
            if (hls) {
                // `track.index` es el índice absoluto del contenedor (o >=1000 en subtítulos
                // externos), mientras hls.js espera la posición secuencial en `hls.subtitleTracks`.
                // Si el manifiesto HLS no publica pistas de subtítulos (se renderizan con JASSUB
                // o <track>), mantener `hls.subtitleTrack = -1`.
                const manifestSubs = Array.isArray(hls.subtitleTracks) ? hls.subtitleTracks : []
                let targetHlsSubId = -1
                if (typeof track.hlsId === "number" && (manifestSubs.length === 0 || (track.hlsId >= 0 && track.hlsId < manifestSubs.length))) {
                    targetHlsSubId = manifestSubs.length > 0 || !("subtitleTracks" in hls) ? track.hlsId : -1
                } else if (manifestSubs.length > 0) {
                    targetHlsSubId = manifestSubs.findIndex((st) => st.id === track.index)
                }
                hls.subtitleTrack = targetHlsSubId
            }
            setActiveSubtitleIndex(track.index)
            if (!isAuto) setSubtitlesEnabled(true)
            // Una pista sin idioma ("und", común en MKVs de anime) no dice qué idioma prefiere
            // el usuario: guardarlo pisaba la preferencia real (p. ej. "spa") y el siguiente
            // episodio dejaba de elegir subtítulos por idioma. Igual que en audio.
            if (!isAuto && languageFamily(track.language)) {
                setPreferredSubtitleLang(track.language)
            }
        }
    }, [hlsRef, setPreferredSubtitleLang, setSubtitlesEnabled])

    // Guarda: auto-seleccionar UNA sola vez por episodio + lista de pistas.
    // Este efecto también se re-dispara cuando el usuario cambia de pista
    // manualmente (activeAudioIndex está en las deps) — sin esta guarda, la
    // heurística "Latino primero" revertía la selección manual al instante
    // y el menú de audio parecía no funcionar.
    //
    // D4: La guarda incluye `playableUrl` junto a la clave de contenido estable:
    // en maratón los episodios consecutivos suelen compartir exactamente los mismos
    // índices/idiomas ("0:jpn|1:spa"), así que sin `playableUrl` el segundo episodio
    // veía la clave ya procesada y dejaba la pista por defecto del contenedor.
    const audioAutoSelectedForRef = useRef<string | null>(null)
    const audioTracksKey = computeAudioTracksKey(audioTracks)
    const audioSelectionKey = playableUrl && audioTracksKey ? `${playableUrl}\0${audioTracksKey}` : ""
    useEffect(() => {
        if (!audioSelectionKey || audioTracks.length === 0) return
        // Sin el perfil de la serie todavía, elegir ahora daría el global: esperar a la lista.
        if (!audioProfilesReady) return

        // Prioridad máxima: pista elegida explícitamente por el usuario antes
        // de un cambio de stream (direct → transcode).
        const pending = pendingAudioSelectionRef.current
        if (pending) {
            pendingAudioSelectionRef.current = null
            const match = matchPendingAudioTrack(audioTracks, pending)
            if (match) {
                audioAutoSelectedForRef.current = audioSelectionKey
                const applied = applyAudioTrack(match)
                if (applied && match.index !== activeAudioIndex) {
                    awaitingAudioIndexRef.current = match.index
                }
                return
            }
        } else if (audioAutoSelectedForRef.current === audioSelectionKey) {
            return
        }
        audioAutoSelectedForRef.current = audioSelectionKey

        const preferred = matchPreferredAudioTrack({
            tracks: audioTracks,
            preferredAudioProfile: audioProfile,
            preferredAudioLang,
            preferredAudioTrackIndex,
            preferPlayable: streamType === "direct" || streamType === "local" ? isAudioCodecNativelyPlayable : undefined,
        })

        if (preferred) {
            // Pasar { auto: true } para que en direct play no dispare transcode.
            const applied = applyAudioTrack(preferred, { auto: true })
            if (applied && preferred.index !== activeAudioIndex) {
                awaitingAudioIndexRef.current = preferred.index
            }
        }
    }, [audioSelectionKey, audioProfile, audioProfilesReady, preferredAudioLang, preferredAudioTrackIndex, activeAudioIndex, applyAudioTrack, audioTracks, streamType])

    // Misma guarda que el audio: auto-configurar subtítulos UNA vez por episodio + lista
    // de pistas, esperando a que se resuelva la auto-selección de audio del mismo episodio.
    const subtitleAutoSelectedForRef = useRef<string | null>(null)
    const subtitleTracksKey = computeSubtitleTracksKey(subtitleTracks)
    const subtitleSelectionKey = playableUrl && subtitleTracksKey ? `${playableUrl}\0${subtitleTracksKey}` : ""
    useEffect(() => {
        if (awaitingAudioIndexRef.current !== null && activeAudioIndex === awaitingAudioIndexRef.current) {
            awaitingAudioIndexRef.current = null
        }

        const timers: ReturnType<typeof setTimeout>[] = []
        if (
            subtitleSelectionKey &&
            subtitleTracks.length > 0 &&
            subtitleAutoSelectedForRef.current !== subtitleSelectionKey
        ) {
            if (audioTracks.length > 0) {
                if (!audioProfilesReady || audioAutoSelectedForRef.current !== audioSelectionKey) {
                    return
                }
                if (awaitingAudioIndexRef.current !== null && activeAudioIndex !== awaitingAudioIndexRef.current) {
                    return
                }
            }

            subtitleAutoSelectedForRef.current = subtitleSelectionKey
            const currentAudio = audioTracks.find(t => t.index === activeAudioIndex)
            const targetSubtitle = resolveAutoSubtitleTarget({
                subtitleTracks,
                currentAudio,
                subtitlesEnabled,
                autoDisableSubtitlesWhenDubbed,
                preferredSubtitleLang,
            })

            if (targetSubtitle === null) {
                if (activeSubtitleIndex !== null) {
                    timers.push(setTimeout(() => onSelectSubtitle(null, { auto: true }), 0))
                }
            } else if (activeSubtitleIndex !== targetSubtitle.index) {
                timers.push(setTimeout(() => onSelectSubtitle(targetSubtitle, { auto: true }), 0))
            }
        }
        return () => timers.forEach(clearTimeout)
    }, [subtitleSelectionKey, subtitleTracks, audioSelectionKey, audioProfilesReady, audioTracks, activeAudioIndex, preferredSubtitleLang, autoDisableSubtitlesWhenDubbed, activeSubtitleIndex, onSelectSubtitle, subtitlesEnabled])

    return {
        audioTracks,
        setAudioTracks,
        activeAudioIndex,
        setActiveAudioIndex,
        subtitleTracks,
        setSubtitleTracks,
        activeSubtitleIndex,
        onSelectAudio,
        onSelectSubtitle,
    }
}
