import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from "react"
import type Hls from "hls.js"
import type JASSUB from "jassub"
import { usePlayerShortcuts } from "./usePlayerShortcuts"
import { usePlayerJassub } from "./usePlayerJassub"
import { useDriveSubtitleWindow } from "./useDriveSubtitleWindow"
import { usePlayerPgs } from "./usePlayerPgs"
import { usePlayerMediaSession } from "./usePlayerMediaSession"
import { PlayerPreviewManager } from "./player-preview"
import { usePlayerHls } from "./usePlayerHls"
import { useWebSocket } from "@/hooks/use-websocket"
import { useApiWebSocketUrl } from "@/api/client/use-api-websocket-url"
import { useMediastreamShutdownTranscodeStream, usePreloadMediastreamMediaContainer } from "@/api/hooks/mediastream.hooks"
import { useGetSettings } from "@/api/hooks/settings.hooks"
import { usePlayerStore } from "@/lib/store"
import { persistLibraryPatch } from "@/lib/server/persist-settings"
import type { AspectRatioMode } from "./video-aspect"
import { useShallow } from "zustand/react/shallow"
import type { PlayerCoreProps, PlayerCore, PlayerStats } from "./player-core.types"

import { usePlayerSkip } from "./usePlayerSkip"
import { isMovieFormat } from "./skip-windows"
import { usePlayerVolume } from "./usePlayerVolume"
import { usePlayerTrackSelection } from "./usePlayerTrackSelection"
import { usePlayerDuration } from "./usePlayerDuration"
import { usePlayerSeek } from "./usePlayerSeek"
import { usePlayerFullscreen } from "./usePlayerFullscreen"
import { usePlayerBackendSync } from "./usePlayerBackendSync"
import { formatPlaybackTime } from "./format-playback-time"
import { usePlayerStreamSwitch } from "./usePlayerStreamSwitch"
import { usePlayerPlaybackPrefs } from "./usePlayerPlaybackPrefs"
import { usePlayerControlsVisibility } from "./usePlayerControlsVisibility"
import { usePlayerVisibilityPause } from "./usePlayerVisibilityPause"
import { usePlayerHlsLevel } from "./usePlayerHlsLevel"
import { useEpisodeTransition } from "./useEpisodeTransition"



export type { PlayerStats, PlayerCore }


export function usePlayerCore(props: PlayerCoreProps): PlayerCore {
    const {
        playableUrl,
        streamUrl,
        backendTracks,
        initialProgressSeconds = 0,
        isInitialProgressPending = false,
        onClose,
        onNextEpisode,
        hasNextEpisode = false,
        onPreviousEpisode,
        hasPreviousEpisode = false,
        replayNonce = 0,
        externalPlaybackActive = false,
        mediaId,
        episodeNumber,
        malId,
        clientId,
        mediaFormat,
        title,
        nextStreamUrl,
        nextEpisodeNumber,
        nextMediaId,
        nextMalId,
        nextMediaFormat,
        isQueuePlayback = false,
        streamType,
        onRequestStreamTypeChange,
        onDirectPlayFailed,
        streamRequestError,
        metadataDuration,
    } = props

    const videoRef = useRef<HTMLVideoElement>(null)
    const containerRef = useRef<HTMLDivElement>(null)
    const hlsRef = useRef<Hls | null>(null)
    const jassubRef = useRef<JASSUB | null>(null)
    const streamSwitchResumeRef = useRef<number | null>(null)
    
    const [previewManager, setPreviewManager] = useState<PlayerPreviewManager | null>(null)

    const thumbRef = useRef<HTMLDivElement>(null)
    const progressInputRef = useRef<HTMLInputElement>(null)

    const flashTimeoutRef = useRef<NodeJS.Timeout | null>(null)
    useEffect(() => {
        return () => {
            if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current)
        }
    }, [])

    const [isPlaying, setIsPlaying] = useState(false)
    // Duración saneada con fallback a ffprobe (ver usePlayerDuration).
    const { duration, setDuration } = usePlayerDuration(metadataDuration)
    // Volumen con persistencia (hook extraído; ver usePlayerVolume).
    const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
    const [isBuffering, setIsBuffering] = useState(false)
    const streamInstanceKey = `${playableUrl}__${replayNonce}`
    const [prevStreamInstanceKey, setPrevStreamInstanceKey] = useState(streamInstanceKey)
    if (streamInstanceKey !== prevStreamInstanceKey) {
        setPrevStreamInstanceKey(streamInstanceKey)
        // Al cambiar de episodio o reiniciar (replayNonce) sin pasar por "", resetear status en este mismo render
        // para que useEpisodeTransition no confunda el "ready" del episodio anterior.
        setStatus("loading")
        setIsBuffering(true)
    }
    const isAudioFadingRef = useRef(false)
    const flushSyncRef = useRef<((options?: { completed?: boolean }) => void) | null>(null)
    const eagerStartSkipRef = useRef<(() => boolean) | null>(null)
    const { volume, isMuted, handleVolume, toggleMute } = usePlayerVolume({ videoRef, status, isAudioFadingRef })

    const handleBeforeTransitionCommit = useCallback((options?: { completed?: boolean }) => {
        flushSyncRef.current?.(options)
    }, [])
    const handleNewEpisodeTransitionReady = useCallback(() => {
        return eagerStartSkipRef.current?.() ?? false
    }, [])

    const {
        transition: episodeTransition,
        phaseRef: transitionPhaseRef,
        requestNextEpisodeTransition,
        requestOutroSkipTransition,
        cancelTransition: cancelEpisodeTransition,
    } = useEpisodeTransition({
        videoRef,
        episodeKey: `${mediaId ?? ""}_${episodeNumber ?? ""}_${playableUrl}_${replayNonce}`,
        playableUrl,
        status,
        volume,
        isMuted,
        isAudioFadingRef,
        onBeforeCommit: handleBeforeTransitionCommit,
        onNewEpisodeReady: handleNewEpisodeTransitionReady,
    })
    // Cambios de stream a mitad de reproducción (ver usePlayerStreamSwitch).
    const { isStreamSwitching, streamSwitchReason, setFallbackStreamSwitching, onAudioStreamSwitch, switchSource } = usePlayerStreamSwitch({
        videoRef,
        streamSwitchResumeRef,
        status,
        mediaId,
        episodeNumber,
        streamType,
        onRequestStreamTypeChange,
    })
    const [errorMsg, setErrorMsg] = useState("")
    const [flash, setFlash] = useState<"play" | "pause" | null>(null)
    const [retryNonce, setRetryNonce] = useState(0)

    const retryStream = useCallback(() => {
        setStatus("loading")
        setIsBuffering(true)
        setErrorMsg("")
        setRetryNonce(n => n + 1)
    }, [])

    const [isJassubLoading, setIsJassubLoading] = useState(false)
    const [isPgsLoading, setIsPgsLoading] = useState(false)
    const { hlsLevels, setHlsLevels, activeHlsLevel, setActiveHlsLevel, setHlsLevel } = usePlayerHlsLevel({ hlsRef })

    const {
        setFullscreen: setGlobalFullscreen,
        autoSkipIntro: autoSkipIntroPref,
        setAutoSkipIntro,
        autoSkipOutro: autoSkipOutroPref,
        setAutoSkipOutro,
        skipStepSeconds: skipStepSecondsPref,
        playbackRate: playbackRatePref,
        setPlaybackRate: setPlaybackRatePref,
        preferredAudioLang,
        preferredSubtitleLang,
        aspectRatio: globalAspectRatioPref,
        setAspectRatio: setGlobalAspectRatioPref,
        aspectRatioBySeries,
        setAspectRatioForSeries,
        subtitleSize: subtitleSizePref,
        setSubtitleSize: setSubtitleSizePref,
        loopEnabled: loopEnabledPref,
        setLoopEnabled: setLoopEnabledPref,
        autoDisableSubtitlesWhenDubbed,
        marathonMode: marathonModePref,
        controlsHideDelayMs,
        setControlsHideDelayMs,
    } = usePlayerStore(
        // Note: playerVolume/setPlayerVolume already destructured above (D3).
        useShallow(state => ({
            setFullscreen: state.setFullscreen,
            autoSkipIntro: state.autoSkipIntro,
            setAutoSkipIntro: state.setAutoSkipIntro,
            autoSkipOutro: state.autoSkipOutro,
            setAutoSkipOutro: state.setAutoSkipOutro,
            skipStepSeconds: state.skipStepSeconds,
            playbackRate: state.playbackRate,
            setPlaybackRate: state.setPlaybackRate,
            preferredAudioLang: state.preferredAudioLang,
            preferredSubtitleLang: state.preferredSubtitleLang,
            aspectRatio: state.aspectRatio,
            setAspectRatio: state.setAspectRatio,
            aspectRatioBySeries: state.aspectRatioBySeries,
            setAspectRatioForSeries: state.setAspectRatioForSeries,
            subtitleSize: state.subtitleSize,
            setSubtitleSize: state.setSubtitleSize,
            loopEnabled: state.loopEnabled,
            setLoopEnabled: state.setLoopEnabled,
            autoDisableSubtitlesWhenDubbed: state.autoDisableSubtitlesWhenDubbed,
            marathonMode: state.marathonMode,
            controlsHideDelayMs: state.controlsHideDelayMs,
            setControlsHideDelayMs: state.setControlsHideDelayMs,
        }))
    )

    const isMovie = isMovieFormat(mediaFormat)
    const marathonMode = !isMovie && marathonModePref

    // Auto-ocultado de controles y panel de ajustes (ver usePlayerControlsVisibility).
    const { controlsVisible, setControlsVisible, isSettingsOpen, setIsSettingsOpen, triggerControlsVisibility } = usePlayerControlsVisibility({
        isPlaying,
        hideDelayMs: controlsHideDelayMs,
    })
    
    const { isFullscreen, toggleFullscreen } = usePlayerFullscreen({ containerRef, videoRef, setGlobalFullscreen })

    const { data: serverSettings } = useGetSettings()
    const serverSeriesAspectRaw = mediaId ? serverSettings?.library?.aspectRatioBySeries?.[String(mediaId)] : undefined
    const serverSeriesAspect: AspectRatioMode | undefined =
        serverSeriesAspectRaw === "contain" ||
        serverSeriesAspectRaw === "fill" ||
        serverSeriesAspectRaw === "cover" ||
        serverSeriesAspectRaw === "16/9" ||
        serverSeriesAspectRaw === "21/9"
            ? serverSeriesAspectRaw
            : undefined

    // Si el servidor tiene una relación de aspecto guardada para esta serie y el
    // store local aún no la tenía (ej. nuevo navegador/dispositivo), reflejarla.
    useEffect(() => {
        if (mediaId && serverSeriesAspect && !aspectRatioBySeries[mediaId]) {
            setAspectRatioForSeries(mediaId, serverSeriesAspect)
        }
    }, [mediaId, serverSeriesAspect, aspectRatioBySeries, setAspectRatioForSeries])

    // Aspect ratio efectivo: el override de esta serie gana (local o servidor); el global es fallback.
    // El setter guarda en el store local y persiste en la configuración del servidor.
    const aspectRatioPref = (mediaId && (aspectRatioBySeries[mediaId] || serverSeriesAspect)) || globalAspectRatioPref
    const setAspectRatioPref = useCallback((ratio: AspectRatioMode) => {
        if (mediaId) {
            setAspectRatioForSeries(mediaId, ratio)
            const currentMap = usePlayerStore.getState().aspectRatioBySeries
            const serialized: Record<string, AspectRatioMode> = {}
            for (const [k, v] of Object.entries(currentMap)) {
                serialized[k] = v
            }
            serialized[String(mediaId)] = ratio
            persistLibraryPatch({ aspectRatioBySeries: serialized })
        } else {
            setGlobalAspectRatioPref(ratio)
        }
    }, [mediaId, setAspectRatioForSeries, setGlobalAspectRatioPref])

    const {
        audioTracks,
        setAudioTracks,
        activeAudioIndex,
        setActiveAudioIndex,
        subtitleTracks,
        setSubtitleTracks,
        activeSubtitleIndex,
        onSelectAudio,
        onSelectSubtitle,
    } = usePlayerTrackSelection({
        videoRef,
        hlsRef,
        playableUrl,
        mediaId,
        streamType,
        onRequestStreamTypeChange,
        onAudioStreamSwitch,
    })

    const [showStats, setShowStats] = useState(false)
    const [showShortcuts, setShowShortcuts] = useState(false)
    const [statsData, setStatsData] = useState<PlayerStats | null>(null)

    const wsUrl = useApiWebSocketUrl()
    const { sendJsonMessage } = useWebSocket(wsUrl)
    const lastStatsUpdateRef = useRef(0)

    const chapters = useMemo(() => {
        return backendTracks?.chapters || []
    }, [backendTracks])

    const {
        skipTimesOp,
        skipTimesEd,
        skipMode,
        skipIncludesMergedOpRecap,
        skipRemainingSeconds,
        segmentProgress,
        showNextEpisode,
        countdownSeconds,
        showAutoSkipToast,
        activeChapter,
        remainingProgress,
        skipOpening,
        handleSetAutoSkipIntro,
        handleSetAutoSkipOutro,
        handleSetMarathonMode,
        handleSkipIntro,
        undoSkip,
        showCountdown,
        processTimeUpdates,
        checkManualSkipOverrides,
        advanceToNextEpisode,
        tryEagerStartSkip,
        shouldPrestageNext,
        autoStartOffset,
        skipTimesRecap,
        skipTimesPreview,
    } = usePlayerSkip({
        videoRef,
        playableUrl,
        duration,
        malId,
        episodeNumber,
        chapters,
        mediaFormat,
        autoSkipIntroPref,
        autoSkipOutroPref,
        skipStepSecondsPref,
        initialProgressSeconds,
        isInitialProgressPending,
        replayNonce,
        hasNextEpisode,
        onNextEpisode,
        setAutoSkipIntro,
        setAutoSkipOutro,
        triggerControlsVisibility,
        clientId,
        nextStreamUrl,
        nextEpisodeNumber,
        nextMediaId,
        nextMalId,
        nextMediaFormat,
        isQueuePlayback,
        streamType,
        mediaId,
        preferredAudioLang,
        drivePath: streamUrl,
        onBeforeDirectAdvance: handleBeforeTransitionCommit,
        requestNextEpisodeTransition,
        requestOutroSkipTransition,
        onCancelPendingTransition: cancelEpisodeTransition,
    })

    const hasResumeProgress = Number.isFinite(initialProgressSeconds) && initialProgressSeconds > 0
    const effectiveInitialProgress = hasResumeProgress
        ? initialProgressSeconds
        : (!isInitialProgressPending && autoStartOffset > 0 ? autoStartOffset : 0)
    const initialProgressSource: "resume" | "autoStart" | "none" = hasResumeProgress
        ? "resume"
        : (!isInitialProgressPending && autoStartOffset > 0 ? "autoStart" : "none")

    // Seek con throttle y scrub sin inundar de peticiones (ver usePlayerSeek).
    const { progressBarRef, timeTextRef, isSeeking, setIsSeeking, isSeekingRef, handleSeekStart, handleSeek, handleSeekEnd, skipTime } = usePlayerSeek({
        videoRef,
        thumbRef,
        progressInputRef,
        duration,
        checkManualSkipOverrides,
        triggerControlsVisibility,
    })

    const { mutate: shutdownTranscode } = useMediastreamShutdownTranscodeStream()
    const { mutate: preloadMutate } = usePreloadMediastreamMediaContainer()

    // Proactive preload for TRANSCODE only: kicks off keyframe extraction + the
    // first segments in the background so playback starts without waiting on the
    // on-demand encode. The direct-play branch was removed as redundant — the
    // detail pages (series/movies) now warm the container on hover/page-load, and
    // the RequestMediastreamMediaContainer POST already forces ffprobe for the
    // current episode, so a second direct preload here only duplicated work.
    useEffect(() => {
        const path = streamUrl || playableUrl
        if (!path || streamType !== "transcode") return
        try {
            preloadMutate(
                { path, streamType: "transcode", audioStreamIndex: 0, preferredAudioLang },
                { onError: (err) => console.warn("[player-core] preload transcode failed (silencioso):", err) }
            )
        } catch (err) {
            console.warn("[player-core] preloadMutate error:", err)
        }
    }, [streamUrl, playableUrl, streamType, preferredAudioLang, preloadMutate])


    // Heartbeat, tracking y continuidad hacia el servidor (ver usePlayerBackendSync).
    const { flushBackendSync } = usePlayerBackendSync({
        videoRef,
        mediaId,
        episodeNumber,
        filepath: streamUrl || playableUrl,
        resetKey: `${playableUrl}__${replayNonce}`,
        duration,
        externalPlaybackActive,
        sendJsonMessage,
    })

    useLayoutEffect(() => {
        flushSyncRef.current = (options?: { completed?: boolean }) => flushBackendSync(true, options)
        eagerStartSkipRef.current = tryEagerStartSkip
    }, [flushBackendSync, tryEagerStartSkip])

    useEffect(() => {
        return () => {
            if (clientId) {
                shutdownTranscode({ clientId })
            }
        }
    }, [clientId, shutdownTranscode])


    // HLS and Native video stream management hook
    usePlayerHls({
        videoRef,
        hlsRef,
        playableUrl,
        backendTracks: backendTracks || null,
        initialProgressSeconds: effectiveInitialProgress,
        initialProgressSource,
        isInitialProgressPending,
        streamSwitchResumeRef,
        setStatus,
        setIsBuffering,
        setErrorMsg,
        setHlsLevels,
        onMaxLevelLocked: setActiveHlsLevel,
        setAudioTracks,
        setSubtitleTracks,
        setActiveAudioIndex,
        setIsPlaying,
        onDirectPlayFailed,
        setIsStreamSwitching: setFallbackStreamSwitching,
        retryNonce,
        replayNonce,
        streamRequestError,
    })

    // Subtítulos embebidos de Drive leídos por franjas: informa la posición al servidor y
    // avisa cuando hay subtítulos nuevos para recargar la pista.
    const activeSubtitleTrack = subtitleTracks.find((t) => t.index === activeSubtitleIndex)
    const subtitleRefreshKey = useDriveSubtitleWindow({
        videoRef,
        path: streamUrl,
        active: !!activeSubtitleTrack?.progressive,
    })

    // JASSUB Subtitle renderer hook
    usePlayerJassub({
        videoRef,
        jassubRef,
        activeSubtitleIndex,
        subtitleTracks,
        subtitleSizePref,
        aspectRatio: aspectRatioPref,
        fontUrls: backendTracks?.fontUrls,
        refreshKey: subtitleRefreshKey,
        setIsJassubLoading,
    })

    // --- PGS Plugin ---
    usePlayerPgs({
        videoRef,
        subtitleTracks,
        activeSubtitleIndex,
        aspectRatio: aspectRatioPref,
        setIsPgsLoading,
    })

    // Preview Manager
    useEffect(() => {
        if (!streamUrl || streamType === "online") return

        const video = videoRef.current
        const pm = new PlayerPreviewManager(streamUrl, () => video?.duration ?? 0)
        setPreviewManager(pm)

        // Prepare the current contact sheet only after playback has started.
        // No metadata request or image generation blocks the first frame.
        let warmTimer: ReturnType<typeof setTimeout> | undefined
        const warm = () => {
            warmTimer = setTimeout(() => {
                pm.prewarm()
            }, 5000)
        }
        video?.addEventListener("playing", warm, { once: true })
        if (video && !video.paused && video.readyState >= 3) {
            video.removeEventListener("playing", warm)
            warm()
        }

        return () => {
            clearTimeout(warmTimer)
            video?.removeEventListener("playing", warm)
            pm.cleanup()
            setPreviewManager(null)
        }
    }, [streamUrl, streamType])

    const togglePlay = useCallback(() => {
        const video = videoRef.current
        if (!video || status !== "ready") return

        if (flashTimeoutRef.current) clearTimeout(flashTimeoutRef.current)

        if (video.paused) {
            video.play()
                .then(() => {
                    setIsPlaying(true)
                    setFlash("play")
                    flashTimeoutRef.current = setTimeout(() => setFlash(null), 400)
                })
                .catch((e) => console.error("Playback failed:", e))
        } else {
            if (transitionPhaseRef.current === "exiting") {
                cancelEpisodeTransition()
            }
            video.pause()
            flushBackendSync(true)
            setIsPlaying(false)
            setFlash("pause")
            flashTimeoutRef.current = setTimeout(() => setFlash(null), 400)
        }
    }, [status, flushBackendSync, transitionPhaseRef, cancelEpisodeTransition])




    const handleToggleSubtitle = useCallback(() => {
        if (subtitleTracks.length === 0) return
        if (activeSubtitleIndex !== null) {
            onSelectSubtitle(null)
        } else {
            const preferred = (preferredSubtitleLang && subtitleTracks.find(t => t.language?.toLowerCase() === preferredSubtitleLang?.toLowerCase())) || subtitleTracks[0]
            onSelectSubtitle(preferred)
        }
    }, [subtitleTracks, activeSubtitleIndex, preferredSubtitleLang, onSelectSubtitle])

    const { changePlaybackRate } = usePlayerPlaybackPrefs({
        videoRef,
        status,
        playbackRate: playbackRatePref,
        setPlaybackRate: setPlaybackRatePref,
        loopEnabled: loopEnabledPref,
    })


    const canTriggerNext = Boolean(onNextEpisode && hasNextEpisode)
    const canTriggerPrev = Boolean(onPreviousEpisode && hasPreviousEpisode)
    // Media Session API hook (moved here to ensure togglePlay and skipTime are defined)
    usePlayerMediaSession({
        videoRef,
        isPlaying,
        title,
        episodeNumber,
        togglePlay,
        skipTime,
        onNextEpisode: canTriggerNext ? advanceToNextEpisode : undefined,
        hasNextEpisode,
    })


    usePlayerVisibilityPause({ videoRef, setIsPlaying })

    const isShortcutNextCardVisible = showNextEpisode && !(skipMode === "outro" && canTriggerNext) && episodeTransition.phase === "idle"

    // Keyboard shortcuts hook
    usePlayerShortcuts({
        videoRef,
        isFullscreen,
        skipMode,
        showNextEpisode: canTriggerNext,
        showNextCard: isShortcutNextCardVisible,
        onNextEpisode: canTriggerNext ? advanceToNextEpisode : undefined,
        hasPreviousEpisode: canTriggerPrev,
        onPreviousEpisode: canTriggerPrev ? onPreviousEpisode : undefined,
        handleSkipIntro,
        onClose,
        skipOpening,
        skipTime,
        toggleMute,
        togglePlay,
        toggleFullscreen,
        setIsSettingsOpen,
        setShowStats,
        onToggleEpisodesSidebar: props.onToggleEpisodesSidebar,
        onToggleQueueSidebar: props.onToggleQueueSidebar,
        onToggleSubtitle: handleToggleSubtitle,
        handleVolume,
        onToggleShortcuts: () => setShowShortcuts((prev) => !prev),
        onEscape: props.onEscape,
    })

    const handleTimeUpdate = useCallback(() => {
        const video = videoRef.current
        if (!video) return
        if (isSeekingRef.current) return

        const curr = video.currentTime
        const rawDur = video.duration
        const total = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : duration

        if (progressBarRef.current) {
            const percent = total > 0 ? (curr / total) : 0
            progressBarRef.current.style.transform = `scaleX(${percent})`
        }

        if (thumbRef.current) {
            const percent = total > 0 ? (curr / total) * 100 : 0
            thumbRef.current.style.transform = `translateX(${percent}%)`
        }

        if (progressInputRef.current) {
            progressInputRef.current.value = String(curr)
            progressInputRef.current.setAttribute("aria-valuetext", `${formatPlaybackTime(curr)} de ${formatPlaybackTime(total)}`)
        }

        if (timeTextRef.current) {
            timeTextRef.current.innerText = formatPlaybackTime(curr)
        }

        const now = Date.now()
        // Sin force: flushBackendSync respeta su propio intervalo.
        flushBackendSync(false)

        processTimeUpdates(curr, total)

        // Stats for Nerds calculation
        if (showStats && now - lastStatsUpdateRef.current >= 1000) {
            lastStatsUpdateRef.current = now
            setStatsData({
                currentTime: curr.toFixed(2),
                duration: total.toFixed(2),
                buffer: video.buffered.length > 0 ? (video.buffered.end(video.buffered.length - 1) - curr).toFixed(2) : "0.00",
                resolution: `${video.videoWidth}x${video.videoHeight}`,
                playbackRate: video.playbackRate.toString(),
                volume: Math.round(video.volume * 100).toString(),
                source: playableUrl.substring(0, 50) + "...",
            })
        }
    }, [showStats, processTimeUpdates, flushBackendSync, playableUrl, duration, isSeekingRef, progressBarRef, timeTextRef])

    // Última versión de handleTimeUpdate para el efecto de abajo, que solo debe
    // re-evaluar al cambiar las preferencias de skip (no en cada render).
    const handleTimeUpdateRef = useRef(handleTimeUpdate)
    useLayoutEffect(() => {
        handleTimeUpdateRef.current = handleTimeUpdate
    }, [handleTimeUpdate])

    useEffect(() => {
        const video = videoRef.current
        if (!video || (typeof video.readyState === "number" && video.readyState < 1)) return
        handleTimeUpdateRef.current()
    }, [autoSkipIntroPref, autoSkipOutroPref, marathonMode, skipTimesOp, skipTimesEd, skipTimesRecap, skipTimesPreview, chapters, isInitialProgressPending, initialProgressSeconds])


    const domElements = useMemo(() => ({
        videoElement: videoRef as React.RefObject<HTMLVideoElement>,
        containerElement: containerRef as React.RefObject<HTMLDivElement>,
        progressBarElement: progressBarRef as React.RefObject<HTMLDivElement>,
        thumbElement: thumbRef as React.RefObject<HTMLDivElement>,
        progressInputElement: progressInputRef as React.RefObject<HTMLInputElement>,
        timeTextElement: timeTextRef as React.RefObject<HTMLSpanElement>,
    }), [progressBarRef, timeTextRef])

    const state = useMemo(() => ({
        isPlaying, duration, volume, isMuted, isFullscreen, controlsVisible, controlsHideDelayMs, status, isStreamSwitching, streamSwitchReason, errorMsg, isBuffering, isSeeking, flash, skipMode, skipIncludesMergedOpRecap, skipRemainingSeconds, segmentProgress, showNextEpisode, hasNextEpisode, hasPreviousEpisode: canTriggerPrev, countdownSeconds, showCountdown, audioTracks, activeAudioIndex, subtitleTracks, activeSubtitleIndex, isJassubLoading, isPgsLoading, isSettingsOpen, remainingProgress, showAutoSkipToast,
        autoSkipIntro: autoSkipIntroPref,
        autoSkipOutro: autoSkipOutroPref,
        playbackRate: playbackRatePref,
        aspectRatio: aspectRatioPref,
        subtitleSize: subtitleSizePref,
        loopEnabled: loopEnabledPref,
        showStats,
        showShortcuts,
        statsData,
        hlsLevels,
        activeHlsLevel,
        previewManager,
        get currentTime() {
            return videoRef.current?.currentTime || 0
        },
        autoDisableSubtitlesWhenDubbed,
        marathonMode,
        isQueuePlayback,
        skipTimesOp,
        skipTimesEd,
        skipTimesRecap,
        skipTimesPreview,
        chapters,
        activeChapter,
        episodeTransition,
        shouldPrestageNext,
        autoStartOffset,
    }), [isPlaying, duration, volume, isMuted, isFullscreen, controlsVisible, controlsHideDelayMs, status, isStreamSwitching, streamSwitchReason, errorMsg, isBuffering, isSeeking, flash, skipMode, skipIncludesMergedOpRecap, skipRemainingSeconds, segmentProgress, showNextEpisode, hasNextEpisode, canTriggerPrev, countdownSeconds, showCountdown, audioTracks, activeAudioIndex, subtitleTracks, activeSubtitleIndex, isJassubLoading, isPgsLoading, isSettingsOpen, remainingProgress, showAutoSkipToast, autoSkipIntroPref, autoSkipOutroPref, playbackRatePref, aspectRatioPref, subtitleSizePref, loopEnabledPref, showStats, showShortcuts, statsData, hlsLevels, activeHlsLevel, previewManager, autoDisableSubtitlesWhenDubbed, marathonMode, isQueuePlayback, skipTimesOp, skipTimesEd, skipTimesRecap, skipTimesPreview, chapters, activeChapter, episodeTransition, shouldPrestageNext, autoStartOffset])

    const actions = useMemo(() => ({
        setIsPlaying, setDuration, setIsBuffering, setIsSeeking, setControlsVisible, setControlsHideDelayMs, setIsSettingsOpen, triggerControlsVisibility, togglePlay, handleSeek, handleSeekStart, handleSeekEnd, skipTime, handleVolume, toggleMute, onSelectAudio, onSelectSubtitle, toggleFullscreen, handleSkipIntro, undoSkip, handleTimeUpdate,
        changePlaybackRate, setShowShortcuts,
        // Los flags de Biblioteca se persisten al servidor: Ajustes sincroniza el
        // store desde el servidor al montarse y, si no, revertía lo cambiado aquí.
        setAutoSkipIntro: (val: boolean) => { handleSetAutoSkipIntro(val); persistLibraryPatch({ autoSkipIntro: val }) },
        setAutoSkipOutro: (val: boolean) => { handleSetAutoSkipOutro(val); persistLibraryPatch({ autoSkipOutro: val }) },
        setHlsLevel,
        setAspectRatio: setAspectRatioPref,
        setSubtitleSize: setSubtitleSizePref,
        setLoopEnabled: setLoopEnabledPref,
        setMarathonMode: (val: boolean) => { if (isMovie) return; handleSetMarathonMode(val); persistLibraryPatch({ marathonMode: val }) },
        setAutoDisableSubtitlesWhenDubbed: (val: boolean) => { usePlayerStore.getState().setAutoDisableSubtitlesWhenDubbed(val); persistLibraryPatch({ autoDisableSubtitlesWhenDubbed: val }) },
        retryStream,
        switchSource,
        flushProgressSync: (options?: { completed?: boolean }) => flushBackendSync(true, options),
        cancelEpisodeTransition,
        advanceToNextEpisode,
        previousEpisode: onPreviousEpisode,
        tryEagerStartSkip,
    }), [isMovie, switchSource, setDuration, setIsSeeking, setControlsVisible, setControlsHideDelayMs, setIsSettingsOpen, triggerControlsVisibility, togglePlay, handleSeek, handleSeekStart, handleSeekEnd, skipTime, handleVolume, toggleMute, onSelectAudio, onSelectSubtitle, toggleFullscreen, handleSkipIntro, undoSkip, handleTimeUpdate, changePlaybackRate, handleSetAutoSkipIntro, handleSetAutoSkipOutro, setHlsLevel, handleSetMarathonMode, retryStream, flushBackendSync, setAspectRatioPref, setSubtitleSizePref, setLoopEnabledPref, cancelEpisodeTransition, advanceToNextEpisode, onPreviousEpisode, tryEagerStartSkip])

    return { domElements, state, actions }
}
