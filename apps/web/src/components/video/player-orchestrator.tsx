import React, { useMemo, useState, useEffect, useCallback } from "react"
import { authorizeResourceUrl } from "@/api/client/auth"
import { useRequestMediastreamMediaContainer, usePreloadMediastreamMediaContainer } from "@/api/hooks/mediastream.hooks"
import { useGetSettings } from "@/api/hooks/settings.hooks"
import { useMediaAudioProfiles } from "@/api/hooks/media_audio.hooks"
import { usePlayerCore } from "./player-core"
import { PlayerUI } from "./player-ui"
import { useMpvPlayer } from "./use-mpv-player"
import { MpvOverlay } from "./mpv-overlay"
import { useDriveSubtitleExtraction } from "./useDriveSubtitleExtraction"
import { isDrivePath } from "./drive-subtitles"
import { getClientCapabilities, isAudioCodecNativelyPlayable, supportsNativeAudioTracks } from "./client-capabilities"
import { STREAM_FILE_MISSING_MSG, STREAM_DRIVE_AUTH_MSG } from "./player-overlays"
import type { EpisodeSource } from "@/api/types/unified.types"
import type { Mediastream_StreamType, Audio, Subtitle } from "@/api/generated/types"
import type { VideoPlayerProps } from "./player"
import { useAppStore, usePlayerStore, useQueueStore } from "@/lib/store"
import { toast } from "sonner"
import { withClientId } from "./stream-client-id"
import { isMovieFormat } from "./skip-windows"
import { effectiveAudioProfile, matchPreferredAudioTrack } from "./track-selection"
import { resolveMpvAudioTrackIndex, resolveMpvPlayTarget } from "./mpv-target"
import { useNextEpisodePrestage, type StandbyMediaReady } from "./useNextEpisodePrestage"

interface OrchestratorProps extends VideoPlayerProps {
    playableUrl?: string
}

function makeClientId(): string {
    return Math.random().toString(36).substring(2, 11)
}

function withPreferredHlsAudio(url: string, audioIndex: number): string {
    if (!url || audioIndex < 0 || !url.includes("master.m3u8")) return url
    const sep = url.includes("?") ? "&" : "?"
    return `${url}${sep}audio=${encodeURIComponent(String(audioIndex))}`
}

export function VideoPlayerOrchestrator(props: OrchestratorProps) {
    const [streamType, setStreamType] = useState<string>(props.streamType || "direct")
    // force:true acompaña un cambio manual a transcode (ej. cambio de pista de audio en
    // direct play) para que el backend inicialice el transcoder aunque el toggle global
    // esté apagado. Se resetea en cualquier otra transición de stream.
    const [forceTranscode, setForceTranscode] = useState(false)
    const [clientId, setClientId] = useState<string>(() => makeClientId())
    const [adoptedContainer, setAdoptedContainer] = useState<StandbyMediaReady | null>(null)
    const [prestageStreamKey, setPrestageStreamKey] = useState<string | null>(null)
    const [mpvPlayedStreamKey, setMpvPlayedStreamKey] = useState<string | null>(null)
    const [isOpeningMpv, setIsOpeningMpv] = React.useState(false)
    const externalMpvSessionRef = React.useRef(false)
    const { data: serverSettings } = useGetSettings()
    const autoPlayNextEpisode = serverSettings?.library?.autoPlayNextEpisode ?? true

    // Wrapper que resetea force por defecto: solo las llamadas que pasan {force:true}
    // (cambio manual de audio) lo activan.
    const requestStreamType = useCallback((type: string, opts?: { force?: boolean }) => {
        setForceTranscode(!!opts?.force)
        setStreamType(type)
    }, [])

    const currentStreamKey = `${props.streamUrl}_${props.episodeNumber}_${props.streamType}`
    const mpvStreamKey = `${currentStreamKey}_${props.replayNonce ?? 0}`
    const isLocal = Boolean(props.streamUrl) && (props.streamType || "direct") !== "online"
    const baseClientCapabilities = useMemo(() => getClientCapabilities(), [])
    const audioProfilesQuery = useMediaAudioProfiles()
    const seriesAudioProfile = props.mediaId
        ? audioProfilesQuery.data?.find(p => p.mediaId === props.mediaId)?.audioProfile
        : undefined
    const storePreferredAudioProfile = usePlayerStore((state) => state.preferredAudioProfile)
    const storePreferredAudioLang = usePlayerStore((state) => state.preferredAudioLang)
    const storeRememberedTrackIndex = usePlayerStore((state) => (
        props.mediaId ? (state.preferredAudioTrackIndex[props.mediaId] ?? -1) : -1
    ))

    // Snapshot de preferencia de audio por apertura de episodio: evita que un cambio
    // manual de pista en mitad de la reproducción altere `clientCapabilities` o
    // `playableUrl` y dispare una recarga innecesaria del stream. Si los perfiles por
    // serie todavía están cargando, omitimos el perfil para que el servidor lo resuelva
    // directo desde SQLite sin carrera.
    const profilesPending = Boolean(props.mediaId) && audioProfilesQuery.isPending
    const liveAudioPref = {
        profile: profilesPending
            ? ""
            : effectiveAudioProfile({
                globalProfile: storePreferredAudioProfile,
                seriesProfile: seriesAudioProfile,
                rememberedTrackIndex: storeRememberedTrackIndex,
            }),
        lang: profilesPending ? "" : storePreferredAudioLang,
        trackIndex: storeRememberedTrackIndex,
    }
    const [audioPrefSnapshot, setAudioPrefSnapshot] = useState(() => liveAudioPref)

    const clientCapabilities = useMemo(() => ({
        ...baseClientCapabilities,
        ...(audioPrefSnapshot.profile ? { preferredAudioProfile: audioPrefSnapshot.profile } : {}),
        ...(audioPrefSnapshot.lang ? { preferredAudioLang: audioPrefSnapshot.lang } : {}),
    }), [baseClientCapabilities, audioPrefSnapshot.profile, audioPrefSnapshot.lang])

    const activeQueuePlayItem = useQueueStore((s) => s.activeQueuePlayItem)
    const playlistQueue = useQueueStore((s) => s.playlistQueue)
    const currentQueueIndex = useQueueStore((s) => s.currentQueueIndex)
    const queueRepeatMode = useQueueStore((s) => s.queueRepeatMode)

    const isQueuePlayback = Boolean(
        activeQueuePlayItem ||
        (currentQueueIndex >= 0 &&
            playlistQueue[currentQueueIndex] &&
            playlistQueue[currentQueueIndex].playableUrl === props.streamUrl)
    )

    const queueNextItem = useMemo(() => {
        if (!isQueuePlayback || playlistQueue.length === 0) return null
        if (activeQueuePlayItem && queueRepeatMode === "one") {
            return activeQueuePlayItem
        }
        if (currentQueueIndex >= 0) {
            if (currentQueueIndex + 1 < playlistQueue.length) {
                return playlistQueue[currentQueueIndex + 1]
            }
            if (queueRepeatMode === "all") {
                return playlistQueue[0]
            }
        }
        if (props.nextStreamUrl) {
            return playlistQueue.find((i) => i.playableUrl === props.nextStreamUrl) ?? null
        }
        return null
    }, [isQueuePlayback, activeQueuePlayItem, playlistQueue, currentQueueIndex, queueRepeatMode, props.nextStreamUrl])

    const resolvedNextMalId = props.nextMalId !== undefined ? props.nextMalId : (queueNextItem ? queueNextItem.malId : props.malId)
    const resolvedNextMediaId = props.nextMediaId ?? queueNextItem?.mediaId ?? props.mediaId
    const resolvedNextEpisodeNumber = props.nextEpisodeNumber ?? queueNextItem?.episodeNumber ?? (props.episodeNumber != null ? props.episodeNumber + 1 : undefined)
    const resolvedNextMediaFormat = props.nextMediaFormat ?? queueNextItem?.mediaFormat ?? props.mediaFormat

    const autoSkipOpeningEnabled = usePlayerStore((state) => !isMovieFormat(resolvedNextMediaFormat) && (state.marathonMode || state.autoSkipIntro))

    const { standbyReady, markStandbyAdopted, consumeStandby } = useNextEpisodePrestage({
        currentStreamUrl: props.streamUrl,
        nextStreamUrl: props.nextStreamUrl,
        baseStreamType: props.streamType || "direct",
        isLocal,
        shouldPrestage: prestageStreamKey === currentStreamKey,
        clientCapabilities,
        nextMalId: resolvedNextMalId,
        nextMediaId: resolvedNextMediaId,
        nextEpisodeNumber: resolvedNextEpisodeNumber,
        autoSkipOpeningEnabled,
        mediaFormat: props.mediaFormat,
        nextMediaFormat: resolvedNextMediaFormat,
    })

    const [prevStreamKey, setPrevStreamKey] = useState(currentStreamKey)
    if (currentStreamKey !== prevStreamKey) {
        setPrevStreamKey(currentStreamKey)
        setAudioPrefSnapshot(liveAudioPref)
        setForceTranscode(false)
        setStreamType(props.streamType || "direct")
        setPrestageStreamKey(null)
        const expectedType = props.streamType || "direct"
        if (
            standbyReady &&
            props.streamUrl &&
            standbyReady.path === props.streamUrl &&
            standbyReady.streamType === expectedType
        ) {
            markStandbyAdopted(standbyReady.clientId)
            setClientId(standbyReady.clientId)
            setAdoptedContainer(standbyReady)
        } else {
            setAdoptedContainer(null)
        }
    }

    useEffect(() => {
        if (adoptedContainer) {
            consumeStandby(adoptedContainer.clientId)
        }
    }, [adoptedContainer, consumeStandby])

    const isLocalActive = Boolean(props.streamUrl) && streamType !== "online"
    const hasValidAdopted = Boolean(
        adoptedContainer &&
        adoptedContainer.path === props.streamUrl &&
        adoptedContainer.clientId === clientId &&
        adoptedContainer.streamType === streamType &&
        !forceTranscode
    )

    const requestVariables = useMemo(() => ({
        path: props.streamUrl,
        streamType: streamType as Mediastream_StreamType,
        clientID: clientId,
        force: forceTranscode,
        clientCapabilities,
    }), [props.streamUrl, streamType, clientId, forceTranscode, clientCapabilities])

    const { data: queriedData, error: streamRequestFailure } = useRequestMediastreamMediaContainer(
        requestVariables,
        isLocalActive && !hasValidAdopted
    )
    const data = hasValidAdopted && adoptedContainer ? adoptedContainer.data : queriedData

    // Traduce el rechazo del servidor a un mensaje claro para el overlay de error.
    const streamRequestError = useMemo(() => {
        if (!streamRequestFailure) return null
        const serverMsg = streamRequestFailure.message?.toLowerCase() || ""
        if (serverMsg.includes("transcoder not initialized") || serverMsg.includes("transcoder could not be initialized")) {
            return "La conversión de video no está activada o FFmpeg no está disponible en el servidor. Puedes activarla en Ajustes → Rendimiento."
        }
        if (serverMsg.includes("quota")) {
            return "Google Drive limitó las descargas de este archivo (cuota excedida). Inténtalo de nuevo más tarde."
        }
        switch (streamRequestFailure.status) {
            case 409:
                if (serverMsg.includes("solo original")) {
                    return "Este archivo necesita conversión, pero Solo original está activo. Selecciona Automático en Ajustes → Rendimiento → Motor de video y transcodificación."
                }
                if (serverMsg.includes("transcodificación está desactivada")) {
                    return "Este archivo necesita conversión para reproducirse en tu dispositivo. Selecciona Automático en Ajustes → Rendimiento → Motor de video y transcodificación y guarda los cambios."
                }
                return "La configuración actual no permite preparar este episodio. Revisa la política de reproducción en Ajustes → Rendimiento."
            case 424:
                if (serverMsg.includes("no está conectado")) {
                    return "Google Drive no está conectado. Conéctalo en Ajustes → Biblioteca → Google Drive."
                }
                return serverMsg.includes("google drive authorization expired") ? STREAM_DRIVE_AUTH_MSG : "Un servicio externo falló al preparar el episodio. Inténtalo de nuevo en unos segundos."
            case 404:
                return STREAM_FILE_MISSING_MSG
            case 403:
                return "Este archivo está fuera de las carpetas de tu biblioteca. Agrégalo en Ajustes → Biblioteca."
            case 503:
                return "La biblioteca no está disponible en este momento. Inténtalo de nuevo en unos segundos."
            default:
                console.warn("[orchestrator] el servidor no pudo preparar el stream:", streamRequestFailure.status, streamRequestFailure.message)
                return "No pudimos preparar este episodio. Inténtalo de nuevo en unos segundos."
        }
    }, [streamRequestFailure])

    const playableUrl = useMemo(() => {
        if (!isLocalActive) return props.playableUrl || props.streamUrl
        // El id del reproductor viaja en la URL: el servidor lo usa para no mezclar streams.
        const streamUrl = data?.streamUrl
        if (!streamUrl) return ""
        const withId = withClientId(streamUrl, clientId)
        if (forceTranscode || !streamUrl.includes("master.m3u8")) return withId
        const audios = data?.mediaInfo?.audios
        if (!audios || audios.length < 2) return withId
        // En fallback HLS: avisar de entrada al servidor qué pista de audio coincide con
        // la preferencia del usuario para que master.m3u8 la marque DEFAULT=YES y evitar
        // arrancar un ffmpeg en la pista equivocada (ej. AC-3) antes de cambiar a la real.
        const preferred = matchPreferredAudioTrack({
            tracks: audios.map((a: Audio, i: number) => ({
                index: a.index ?? i,
                language: a.language ?? "und",
                title: a.title || a.language || `Audio ${i + 1}`,
                codec: a.codec,
                channels: a.channels,
                default: a.isDefault,
            })),
            preferredAudioProfile: audioPrefSnapshot.profile,
            preferredAudioLang: audioPrefSnapshot.lang,
            preferredAudioTrackIndex: audioPrefSnapshot.trackIndex,
        })
        return preferred ? withPreferredHlsAudio(withId, preferred.index) : withId
    }, [
        isLocalActive,
        props.playableUrl,
        props.streamUrl,
        data?.streamUrl,
        data?.mediaInfo?.audios,
        clientId,
        forceTranscode,
        audioPrefSnapshot.profile,
        audioPrefSnapshot.lang,
        audioPrefSnapshot.trackIndex,
    ])

    // Subtítulos embebidos de un archivo de Drive: el servidor los lista como pendientes
    // (needsExtraction) hasta que el usuario los extrae desde el panel.
    const hasPendingDriveSubtitles = useMemo(
        () => isDrivePath(props.streamUrl) && (data?.mediaInfo?.subtitles ?? []).some((s: Subtitle) => s.needsExtraction),
        [props.streamUrl, data?.mediaInfo?.subtitles]
    )
    const { driveSubtitlesReady, driveFonts } = useDriveSubtitleExtraction({
        path: props.streamUrl,
        hasPending: hasPendingDriveSubtitles,
    })

    const backendTracks = useMemo(() => {
        if (!data?.mediaInfo) return undefined
        const pathParam = `&path=${encodeURIComponent(props.streamUrl)}`
        const fonts = data.mediaInfo.fonts?.length ? data.mediaInfo.fonts : driveFonts
        return {
            audioTracks: data.mediaInfo.audios?.map((a: Audio, i: number) => ({
                index: a.index ?? i,
                language: a.language ?? "und",
                title: a.title || a.language || `Audio ${i + 1}`,
                codec: a.codec,
                channels: a.channels,
                default: a.isDefault
            })) || [],
            subtitleTracks: data.mediaInfo.subtitles?.map((s: Subtitle, i: number) => {
                const trackIdx = s.index ?? i
                const isImageBased = s.isImageBased ?? false
                const endpoint = isImageBased ? "/api/v1/mediastream/subs/pgs" : "/api/v1/mediastream/subtitles"
                const pending = !!s.needsExtraction && !driveSubtitlesReady
                return {
                    index: trackIdx,
                    language: s.language ?? "und",
                    // Sin nombre de pista va vacío: la UI muestra el idioma en texto o, si el MKV
                    // tampoco trae idioma (el servidor manda "und"), "Subtítulos N" (ver track-labels).
                    title: s.title || "",
                    codec: s.codec,
                    default: s.isDefault,
                    forced: s.isForced,
                    isImageBased,
                    needsExtraction: pending,
                    progressive: !!s.progressive,
                    // `path` ubica la caché de los subtítulos externos y de los de Drive
                    // (que no tienen un container activo en el servidor).
                    url: pending ? undefined : authorizeResourceUrl(`${endpoint}?trackIndex=${trackIdx}&clientId=${clientId}${pathParam}${s.progressive && props.initialProgressSeconds ? `&t=${Math.floor(props.initialProgressSeconds)}` : ""}`)
                }
            }) || [],

            chapters: data.mediaInfo.chapters?.map((c: { startTime?: number; endTime?: number; name?: string; type?: string }) => ({
                startTime: c.startTime || 0,
                endTime: c.endTime || 0,
                name: c.name || "",
                type: c.type
            })) || [],
            fontUrls: fonts?.map((font: string) => authorizeResourceUrl(`/api/v1/mediastream/att/${encodeURIComponent(font)}?clientId=${clientId}${pathParam}`)) || []
        }
    }, [data, props.streamUrl, props.initialProgressSeconds, clientId, driveSubtitlesReady, driveFonts])

    const activeStreamType = (data?.streamType && ["local", "online", "direct", "transcode", "optimized"].includes(data.streamType) ? data.streamType : streamType || "direct") as "local" | "online" | "direct" | "transcode" | "optimized"

    const { mutate: preloadTranscode } = usePreloadMediastreamMediaContainer()

    // Warm-up: en direct play con pistas que el motor no puede cambiar nativamente
    // (sin flag AudioVideoTracks, o codecs como AC3 en Chromium), preparamos en el
    // servidor la sesión HLS (media info + keyframes, lo lento en frío: >1 min en
    // un archivo pesado de Drive) sin codificar nada. Así el cambio de pista que
    // obliga a pasar a HLS arranca al instante. Sin condición de transcodeEnabled:
    // ese cambio fuerza el transcoder igual.
    const needsTranscodeForAudioSwitch = useMemo(() => {
        const audios = data?.mediaInfo?.audios ?? []
        if (audios.length < 2) return false
        if (!supportsNativeAudioTracks()) return true
        return audios.some((a: Audio) => !isAudioCodecNativelyPlayable(a.codec))
    }, [data?.mediaInfo?.audios])
    useEffect(() => {
        if (activeStreamType !== "direct" || !needsTranscodeForAudioSwitch || !isLocal || !props.streamUrl) return
        const path = props.streamUrl
        // Tras el arranque: no competir con el buffer inicial del direct play.
        const timer = setTimeout(() => {
            preloadTranscode(
                {
                    path,
                    streamType: "transcode",
                    audioStreamIndex: 0,
                    preferredAudioLang: useAppStore.getState().preferredAudioLang || "",
                    warmOnly: true,
                },
                { onError: (err) => console.warn("[orchestrator] warm-up de la sesión HLS falló (silencioso):", err) }
            )
        }, 5000)
        return () => clearTimeout(timer)
    }, [activeStreamType, needsTranscodeForAudioSwitch, preloadTranscode, props.streamUrl, isLocal])

    // El direct play falló en el cliente (error nativo del <video>): pedir HLS con
    // force. Sin force el servidor recibe las capacidades del cliente, ve que "puede"
    // decodificar el archivo y lo devuelve otra vez a direct play con la misma URL:
    // el reproductor quedaba para siempre en "Preparando el video". force también
    // inicializa el transcoder aunque el toggle global esté apagado — mejor que
    // un error, igual que en el cambio manual de pista.
    const handleDirectPlayFailed = useCallback(() => {
        requestStreamType("transcode", { force: true })
        return true
    }, [requestStreamType])

    const [isEpisodesSidebarOpen, setIsEpisodesSidebarOpen] = useState(false)
    const [isQueueSidebarOpen, setIsQueueSidebarOpen] = useState(false)
    const handleToggleEpisodesSidebar = useCallback(() => {
        setIsEpisodesSidebarOpen(prev => !prev)
    }, [])
    const handleToggleQueueSidebar = useCallback(() => {
        setIsQueueSidebarOpen(prev => !prev)
    }, [])

    const handleEscapeRef = React.useRef<() => void>(() => {})

    const core = usePlayerCore({
        ...props,
        nextEpisodeNumber: resolvedNextEpisodeNumber,
        nextMediaId: resolvedNextMediaId,
        nextMalId: resolvedNextMalId,
        nextMediaFormat: resolvedNextMediaFormat,
        isQueuePlayback,
        streamType: activeStreamType,
        playableUrl,
        backendTracks,
        clientId,
        mediaFormat: props.mediaFormat,
        onRequestStreamTypeChange: requestStreamType,
        onDirectPlayFailed: handleDirectPlayFailed,
        streamRequestError,
        metadataDuration: data?.mediaInfo?.duration,
        onToggleEpisodesSidebar: handleToggleEpisodesSidebar,
        onToggleQueueSidebar: handleToggleQueueSidebar,
        externalPlaybackActive: isOpeningMpv || mpvPlayedStreamKey === mpvStreamKey,
        onEscape: () => handleEscapeRef.current?.(),
    })

    const shouldPrestageNext = core.state.shouldPrestageNext
    useEffect(() => {
        const timer = setTimeout(() => {
            setPrestageStreamKey(shouldPrestageNext ? currentStreamKey : null)
        }, 0)
        return () => clearTimeout(timer)
    }, [shouldPrestageNext, currentStreamKey])

    useEffect(() => {
        handleEscapeRef.current = () => {
            if (core.state.episodeTransition.phase === "exiting") {
                core.actions.cancelEpisodeTransition()
            } else if (isEpisodesSidebarOpen) {
                setIsEpisodesSidebarOpen(false)
            } else if (isQueueSidebarOpen) {
                setIsQueueSidebarOpen(false)
            } else if (core.state.isSettingsOpen) {
                core.actions.setIsSettingsOpen(false)
            } else if (core.state.showShortcuts) {
                core.actions.setShowShortcuts(false)
            } else if (core.state.isFullscreen) {
                core.actions.toggleFullscreen()
            } else {
                props.onClose()
            }
        }
    }, [isEpisodesSidebarOpen, isQueueSidebarOpen, core, props])

    // External mpv playback (desktop app only): hands local files or the local
    // HTTP proxy URL for Google Drive off to an mpv window while progress keeps
    // syncing through the IPC bridge under the canonical library filepath.
    const mpvPlayTarget = useMemo(() => (
        isLocal
            ? resolveMpvPlayTarget({
                streamUrl: props.streamUrl,
                containerStreamUrl: data?.streamUrl,
            })
            : undefined
    ), [isLocal, props.streamUrl, data?.streamUrl])

    const mpv = useMpvPlayer({
        path: mpvPlayTarget,
        filepath: isLocal ? props.streamUrl : undefined,
        title: props.episodeLabel || props.title,
        mediaId: props.mediaId,
        episodeNumber: props.episodeNumber,
        onExited: (_finalTime, _duration, meta) => {
            const canAdvanceInMpv =
                meta.reachedEnd &&
                !meta.stopRequested &&
                Boolean(props.hasNextEpisode) &&
                Boolean(props.onNextEpisode) &&
                (!isMovieFormat(props.mediaFormat) || isQueuePlayback) &&
                (usePlayerStore.getState().marathonMode || autoPlayNextEpisode)
            if (canAdvanceInMpv) {
                externalMpvSessionRef.current = true
                props.onNextEpisode?.()
                return
            }
            externalMpvSessionRef.current = false
            props.onClose()
        },
    })

    // mpv.play espera a que mpv arranque y conecte su IPC (hasta 10 s) y recién entonces
    // isActive quita el botón: mientras tanto se ignoran más clics, que abrían otra ventana.
    const isOpeningMpvRef = React.useRef(false)
    const handleOpenInMpv = useCallback(async () => {
        if (isOpeningMpvRef.current) return
        isOpeningMpvRef.current = true
        setIsOpeningMpv(true)
        try {
            const current = core.state.currentTime > 5
                ? core.state.currentTime
                : (props.initialProgressSeconds || 0)
            const mpvAudioTrack = resolveMpvAudioTrackIndex(
                backendTracks?.audioTracks,
                core.state.activeAudioIndex,
            )
            core.domElements.videoElement.current?.pause()
            const success = await mpv.play(current, mpvAudioTrack)
            if (success) {
                externalMpvSessionRef.current = true
                setMpvPlayedStreamKey(mpvStreamKey)
            } else {
                externalMpvSessionRef.current = false
                toast.error("No se pudo abrir el episodio en mpv")
            }
        } catch (err) {
            externalMpvSessionRef.current = false
            console.error("[MPV] Error opening external player:", err)
            toast.error("No se pudo abrir el episodio en mpv")
        } finally {
            isOpeningMpvRef.current = false
            setIsOpeningMpv(false)
        }
    }, [mpv, core, backendTracks, props.initialProgressSeconds, mpvStreamKey])

    const canUseMpv = mpv.isDesktop && mpv.isAvailable && isLocal && Boolean(mpvPlayTarget)

    // Si el episodio anterior terminó en mpv con maratón/autoplay activo, abrir el siguiente en mpv al estar listo.
    useEffect(() => {
        if (!externalMpvSessionRef.current) return
        if (props.isInitialProgressPending) return
        if (mpv.isActive || isOpeningMpvRef.current || !canUseMpv) return
        if (mpvPlayedStreamKey === mpvStreamKey) return
        if (isLocal && !data?.streamUrl) return

        let cancelled = false
        const timer = setTimeout(async () => {
            if (cancelled || !externalMpvSessionRef.current || isOpeningMpvRef.current) return
            isOpeningMpvRef.current = true
            setIsOpeningMpv(true)
            try {
                const startAt =
                    props.initialProgressSeconds && props.initialProgressSeconds > 0
                        ? props.initialProgressSeconds
                        : (core.state.autoStartOffset ?? 0)
                const mpvAudioTrack = resolveMpvAudioTrackIndex(
                    backendTracks?.audioTracks,
                    core.state.activeAudioIndex,
                )
                core.domElements.videoElement.current?.pause()
                const success = await mpv.play(startAt, mpvAudioTrack)
                if (!cancelled && success) {
                    setMpvPlayedStreamKey(mpvStreamKey)
                } else if (!cancelled && !success) {
                    externalMpvSessionRef.current = false
                    toast.error("No se pudo continuar en mpv")
                }
            } finally {
                isOpeningMpvRef.current = false
                setIsOpeningMpv(false)
            }
        }, 50)
        return () => {
            cancelled = true
            clearTimeout(timer)
        }
    }, [
        canUseMpv,
        mpvStreamKey,
        data?.streamUrl,
        isLocal,
        mpv,
        mpvPlayedStreamKey,
        props.isInitialProgressPending,
        props.initialProgressSeconds,
        core.state.autoStartOffset,
        core.state.activeAudioIndex,
        core.domElements.videoElement,
        backendTracks?.audioTracks,
    ])

    const isDrive = useMemo(() => {
        return Boolean(props.streamUrl?.includes("/api/v1/drive/play"))
    }, [props.streamUrl])

    const isVideoCopy = activeStreamType === "transcode" && Boolean(data?.videoCopy)

    const episodeSources = useMemo<EpisodeSource[]>(() => {
        if (isDrive) {
            return [
                {
                    title: "Google Drive (Cloud)",
                    quality: "Original",
                    url: props.streamUrl,
                    type: "direct",
                    path: props.streamUrl,
                    priority: 1,
                }
            ]
        }
        return [
            {
                title: "Direct Play",
                quality: "Original",
                url: props.streamUrl,
                type: "direct",
                path: props.streamUrl,
                priority: 1,
            },
            {
                title: isVideoCopy ? "Direct Stream" : "Transcodificado",
                description: isVideoCopy ? "Video original, solo audio convertido" : "Convertido, con calidad adaptativa",
                quality: isVideoCopy ? "Video original" : "Auto HLS",
                url: props.streamUrl,
                type: "transcode",
                path: props.streamUrl,
                priority: 2,
            }
        ]
    }, [props.streamUrl, isDrive, isVideoCopy])

    const switchSource = core.actions.switchSource
    const handleSourceSwitch = useCallback((source: EpisodeSource) => {
        if (source.type) {
            switchSource(source.type)
        }
    }, [switchSource])

    const handleMpvStop = useCallback(() => {
        externalMpvSessionRef.current = false
        return mpv.stop()
    }, [mpv])

    return (
        <>
        {mpv.isActive && (
            <MpvOverlay
                title={props.title}
                episodeLabel={props.episodeLabel}
                onStop={handleMpvStop}
            />
        )}
        <PlayerUI
            title={props.title}
            episodeLabel={props.episodeLabel}
            onClose={props.onClose}
            onOpenInMpv={canUseMpv && !mpv.isActive ? handleOpenInMpv : undefined}
            mpvPending={isOpeningMpv}
            onNextEpisode={props.onNextEpisode}
            onPreviousEpisode={props.onPreviousEpisode}
            playableUrl={playableUrl}
            streamType={activeStreamType as "local" | "online" | "direct" | "transcode" | "optimized"}
            episodeSources={episodeSources}
            onSourceSwitch={handleSourceSwitch}
            core={core}
            mediaId={props.mediaId}
            episodeNumber={props.episodeNumber}
            episodes={props.episodes}
            onSelectEpisode={props.onSelectEpisode}
            mediaFormat={props.mediaFormat}
            nextEpisodeTitle={props.nextEpisodeTitle}
            nextEpisodeNumber={props.nextEpisodeNumber}
            nextEpisodeImage={props.nextEpisodeImage}
            isEpisodesSidebarOpen={isEpisodesSidebarOpen}
            onToggleEpisodesSidebar={handleToggleEpisodesSidebar}
            setIsEpisodesSidebarOpen={setIsEpisodesSidebarOpen}
            isQueueSidebarOpen={isQueueSidebarOpen}
            onToggleQueueSidebar={handleToggleQueueSidebar}
            setIsQueueSidebarOpen={setIsQueueSidebarOpen}
            momentKey={props.momentKey}
            momentTitle={props.momentTitle}
        />
        </>
    )
}
