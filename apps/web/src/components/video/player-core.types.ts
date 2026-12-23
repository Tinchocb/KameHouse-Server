import type { AudioTrack, SubtitleTrack } from "@/components/ui/track-types"
import type { PlayerPreviewManager } from "./player-preview"
import type { EpisodeTransitionState } from "./useEpisodeTransition"

export interface PlayerStats {
    currentTime: string
    duration: string
    buffer: string
    resolution: string
    playbackRate: string
    volume: string
    source: string
}

export interface PlayerCoreProps {
    playableUrl: string
    streamUrl?: string
    backendTracks?: {
        audioTracks: AudioTrack[]
        subtitleTracks: SubtitleTrack[]
        chapters?: { startTime: number; endTime: number; name: string; type?: string }[]
        fontUrls?: string[]
    }
    /** Segundo desde el que arranca la reproducción (p. ej. "Continuar viendo" de la ficha). */
    initialProgressSeconds?: number
    isInitialProgressPending?: boolean
    onNextEpisode?: () => void
    hasNextEpisode?: boolean
    onPreviousEpisode?: () => void
    hasPreviousEpisode?: boolean
    replayNonce?: number
    externalPlaybackActive?: boolean
    mediaId?: number
    episodeNumber?: number
    malId?: number | null
    clientId?: string
    onClose: () => void
    title?: string
    /** e.g. "TV", "TV_SHORT", "MOVIE", "OVA", "SPECIAL" — used to decide fallback skip window */
    mediaFormat?: string | null
    nextStreamUrl?: string
    nextEpisodeTitle?: string
    nextEpisodeNumber?: number
    nextEpisodeImage?: string
    nextMediaId?: number
    nextMalId?: number | null
    nextMediaFormat?: string | null
    isQueuePlayback?: boolean
    streamType?: "local" | "online" | "direct" | "transcode" | "optimized"
    /** Permite al core pedir un cambio de tipo de stream (ej. direct → transcode
     *  cuando el usuario elige una pista de audio y el navegador no soporta
     *  cambiarla nativamente en direct play). */
    onRequestStreamTypeChange?: (type: "transcode" | "direct", opts?: { force?: boolean }) => void
    /** Llamado cuando direct play falla de forma irrecuperable. El orchestrator
     *  puede usarlo para hacer fallback a transcode si está habilitado.
     *  Retorna true si hizo fallback, false si no puede (para mostrar error). */
    onDirectPlayFailed?: () => boolean | void
    /** Mensaje listo para mostrar si el servidor rechazó la petición del stream
     *  (archivo inexistente, fuera de la biblioteca...). Evita esperar el timeout. */
    streamRequestError?: string | null
    /** Duración real del archivo según ffprobe (mediaInfo.duration del server).
     *  Fallback cuando el navegador reporta Infinity/NaN (MKV directo sin
     *  duración en el header): sin esto, todas las lógicas de "cerca del final"
     *  (auto-skip de outro, avance marathon, panel de siguiente episodio) mueren. */
    metadataDuration?: number
    onToggleEpisodesSidebar?: () => void
    onToggleQueueSidebar?: () => void
    onEscape?: () => void
}

export interface PlayerCore {
    domElements: {
        videoElement: React.RefObject<HTMLVideoElement>
        containerElement: React.RefObject<HTMLDivElement>
        progressBarElement: React.RefObject<HTMLDivElement>
        thumbElement: React.RefObject<HTMLDivElement>
        progressInputElement: React.RefObject<HTMLInputElement>
        timeTextElement: React.RefObject<HTMLSpanElement>
    }
    state: {
        isPlaying: boolean
        duration: number
        currentTime: number
        volume: number
        isMuted: boolean
        isFullscreen: boolean
        controlsVisible: boolean
        controlsHideDelayMs: number
        status: "loading" | "ready" | "error"
        /** true cuando el loading corresponde a un cambio de stream mid-playback (ej. audio track switch),
         *  en oposición al loading inicial del player. El overlay usa esto para mostrar un fondo semitransparente
         *  en vez de negro sólido, manteniendo la imagen congelada del video visible. */
        isStreamSwitching: boolean
        /** Qué provocó el cambio de stream: pista de audio, fuente elegida en el menú o fallback de direct play. */
        streamSwitchReason: "audio" | "source" | "fallback"
        errorMsg: string
        isBuffering: boolean
        isSeeking: boolean
        flash: "play" | "pause" | null
        /** null = hidden, "intro" = showing skip-intro button, "outro" = showing skip-outro button */
        skipMode: "intro" | "outro" | "recap" | "preview" | null
        skipRemainingSeconds: number
        /** 0–100: how much of the current skip segment has elapsed (used for progress fill on the button) */
        segmentProgress: number
        showNextEpisode: boolean
        hasNextEpisode: boolean
        hasPreviousEpisode?: boolean
        skipIncludesMergedOpRecap?: boolean
        countdownSeconds: number
        showCountdown: boolean
        remainingProgress: number
        audioTracks: AudioTrack[]
        activeAudioIndex: number
        subtitleTracks: SubtitleTrack[]
        activeSubtitleIndex: number | null
        isJassubLoading: boolean
        isPgsLoading: boolean
        isSettingsOpen: boolean
        autoSkipIntro: boolean
        autoSkipOutro: boolean
        playbackRate: number
        aspectRatio: "contain" | "fill" | "cover" | "16/9" | "21/9"
        subtitleSize: number
        loopEnabled: boolean
        showStats: boolean
        showShortcuts: boolean
        statsData: PlayerStats | null
        hlsLevels: { index: number; label: string; height: number }[]
        activeHlsLevel: number
        previewManager: PlayerPreviewManager | null
        autoDisableSubtitlesWhenDubbed: boolean
        marathonMode: boolean
        isQueuePlayback?: boolean
        /** AniSkip intervals exposed to child components for rendering timeline markers */
        skipTimesOp?: { startTime: number; endTime: number; source?: string }
        skipTimesEd?: { startTime: number; endTime: number; source?: string }
        skipTimesRecap?: { startTime: number; endTime: number; source?: string }
        skipTimesPreview?: { startTime: number; endTime: number; source?: string }
        showAutoSkipToast: "intro" | "outro" | "recap" | "intro-recap" | "segment" | null
        chapters: { startTime: number; endTime: number; name: string; type?: string }[]
        activeChapter: string | null
        episodeTransition: EpisodeTransitionState
        shouldPrestageNext: boolean
        autoStartOffset?: number
    }
    actions: {
        setIsPlaying: (playing: boolean) => void
        setDuration: (duration: number) => void
        setIsBuffering: (buffering: boolean) => void
        setIsSeeking: (seeking: boolean) => void
        setControlsVisible: (visible: boolean) => void
        setControlsHideDelayMs: (ms: number) => void
        setIsSettingsOpen: (open: boolean) => void
        triggerControlsVisibility: () => void
        togglePlay: () => void
        handleSeek: (e: React.ChangeEvent<HTMLInputElement>) => void
        handleSeekStart: () => void
        handleSeekEnd: (e: React.MouseEvent<HTMLInputElement> | React.TouchEvent<HTMLInputElement> | React.KeyboardEvent<HTMLInputElement>) => void
        skipTime: (seconds: number) => void
        handleVolume: (e: React.ChangeEvent<HTMLInputElement> | number) => void
        toggleMute: () => void
        onSelectAudio: (track: AudioTrack, opts?: { auto?: boolean }) => void
        onSelectSubtitle: (track: SubtitleTrack | null, opts?: { auto?: boolean }) => void
        toggleFullscreen: () => void
        handleSkipIntro: () => void
        undoSkip: () => void
        handleTimeUpdate: (e?: React.SyntheticEvent<HTMLVideoElement>) => void
        changePlaybackRate: (rate: number) => void
        setShowShortcuts: (show: boolean) => void
        setAutoSkipIntro: (val: boolean) => void
        setAutoSkipOutro: (val: boolean) => void
        setHlsLevel: (level: number) => void
        setAspectRatio: (val: "contain" | "fill" | "cover" | "16/9" | "21/9") => void
        setSubtitleSize: (val: number) => void
        setLoopEnabled: (val: boolean) => void
        setMarathonMode: (val: boolean) => void
        setAutoDisableSubtitlesWhenDubbed: (val: boolean) => void
        retryStream: () => void
        /** Cambia Direct Play ↔ Transcodificado sin perder la posición. */
        switchSource: (type: string) => void
        flushProgressSync: (options?: { completed?: boolean }) => void
        cancelEpisodeTransition: () => void
        advanceToNextEpisode: () => void
        previousEpisode?: () => void
        tryEagerStartSkip?: () => boolean
    }
}
