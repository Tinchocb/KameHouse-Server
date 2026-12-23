'use no memo'
import { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from "react"
import { aniskipQueryKeys, getAniSkipTimes } from "@/api/hooks/aniskip.hooks"
import { useGetSettings } from "@/api/hooks/settings.hooks"
import { usePreloadMediastreamMediaContainer } from "@/api/hooks/mediastream.hooks"
import { useQueryClient } from "@tanstack/react-query"
import { usePlayerStore, useSkipTimesStore } from "@/lib/store"
import { Mediastream_StreamType } from "@/api/generated/types"
import {
    INTRO_START_SNAP_S,
    OP_MIN_DURATION_S,
    isMovieFormat,
    isIntroChapter,
    isOutroChapter,
    isRecapChapter,
    isPreviewChapter,
    isValidOpeningWindow,
    findActivePreview,
    extendOutroSkip,
    computeAutoStartOffset,
    resolveActiveEd,
    resolveUnifiedOpeningWindow,
    shouldAutoSkip,
    shouldAutoSkipOutro,
} from "./skip-windows"
import type { Chapter, SkipWindow } from "./skip-windows"
import { useMirroredState } from "./use-mirrored-state"
import { usePlayerSkipWindows } from "./usePlayerSkipWindows"
import { prefetchDriveTitleCard } from "./useDriveTitleCard"
import { usePlayerVideoEnded } from "./usePlayerVideoEnded"
import {
    findActiveChapter,
    findSkippableChapter,
    getChapterSkipKey,
} from "./chapter-navigation"
import {
    getSegmentStatus,
    isNearEnd,
    shouldAutoAdvanceMarathon,
    shouldOutroAdvanceToNext,
    shouldPreviewAdvanceToNext,
    shouldShowNextEpisode,
} from "./next-episode-policy"

/** "segment": capítulo intermedio (recap, eyecatch, avance…). */
type AutoSkipToastType = "intro" | "outro" | "recap" | "intro-recap" | "segment"

// ─── Constants ─────────────────────────────────────────────────────────────────

const COUNTDOWN_START = 5
const SEEK_COOLDOWN_MS = 800
/** Ventana máxima (reloj y avance de reproducción) tras pulsar Saltar intro para encadenar una placa tardía con autoSkipIntro apagado. */
const PENDING_OPENING_CONTINUE_MAX_AGE_MS = 10_000
const PENDING_OPENING_CONTINUE_MAX_ADVANCE_S = 10


function setVideoCurrentTime(video: HTMLVideoElement, time: number) {
    video.currentTime = time
}

function finishSeekToTarget(video: HTMLVideoElement, target: number, total: number) {
    // HTML5 <video>.play() cuando currentTime === duration (ended) reinicia desde 00:00.
    if (Number.isFinite(total) && total > 0 && target >= total - 0.5) {
        if (!video.paused) video.pause()
        return
    }
    video.play().catch(() => {})
}

// ─── Types ─────────────────────────────────────────────────────────────────────

interface UsePlayerSkipProps {
    videoRef: React.RefObject<HTMLVideoElement | null>
    playableUrl: string
    duration: number
    malId?: number | null
    episodeNumber?: number
    chapters: Chapter[]
    mediaFormat?: string | null
    autoSkipIntroPref: boolean
    autoSkipOutroPref: boolean
    skipStepSecondsPref: number
    initialProgressSeconds?: number
    isInitialProgressPending?: boolean
    replayNonce?: number
    hasNextEpisode: boolean
    onNextEpisode?: () => void
    setAutoSkipIntro: (val: boolean) => void
    setAutoSkipOutro: (val: boolean) => void
    triggerControlsVisibility: () => void
    clientId?: string
    nextStreamUrl?: string
    nextEpisodeNumber?: number
    nextMediaId?: number | null
    nextMalId?: number | null
    nextMediaFormat?: string | null
    isQueuePlayback?: boolean
    streamType?: "local" | "online" | "direct" | "transcode" | "optimized"
    mediaId?: number | null
    preferredAudioLang?: string
    /** Ruta gdrive:// del episodio (para detectar el resumen por sus subtítulos). */
    drivePath?: string
    onBeforeDirectAdvance?: (options?: { completed?: boolean }) => void
    requestNextEpisodeTransition?: (
        commit: () => void,
        options?: { ended?: boolean; isAutomatic?: boolean; completed?: boolean; onCancel?: () => void }
    ) => boolean
    requestOutroSkipTransition?: (
        commit: () => void,
        options?: { onReveal?: () => void }
    ) => boolean
    onCancelPendingTransition?: () => void
}

// ─── Main Hook ─────────────────────────────────────────────────────────────────

export function usePlayerSkip({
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
    initialProgressSeconds = 0,
    isInitialProgressPending = false,
    replayNonce = 0,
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
    isQueuePlayback = false,
    streamType,
    mediaId,
    preferredAudioLang,
    drivePath,
    onBeforeDirectAdvance,
    requestNextEpisodeTransition,
    requestOutroSkipTransition,
    onCancelPendingTransition,
}: UsePlayerSkipProps) {
    const { data: settings } = useGetSettings()
    const { mutate: preloadStream } = usePreloadMediastreamMediaContainer()
    const queryClient = useQueryClient()
    const autoPlayNextEpisode = settings?.library?.autoPlayNextEpisode ?? true

    const storeMarathonMode = usePlayerStore(state => state.marathonMode)
    const isMovie = isMovieFormat(mediaFormat)
    const isQueueMovie = isMovie && isQueuePlayback && hasNextEpisode
    const canAdvanceMedia = !isMovie || isQueueMovie
    const marathonMode = !isMovie && storeMarathonMode
    const marathonAdvanceMode = canAdvanceMedia && storeMarathonMode

    // ── Refs ────────────────────────────────────────────────────────────────────
    const hasAutoSkippedIntroRef = useRef(false)
    const hasAutoSkippedOutroRef = useRef(false)
    const pendingOpeningEndRef = useRef<{ endTime: number; setAtMs: number } | null>(null)
    const hasAutoSkippedRecapRef = useRef(false)
    const toastTimerRef = useRef<NodeJS.Timeout | null>(null)
    const nextEpisodeTimerRef = useRef<NodeJS.Timeout | null>(null)
    const hasTriggeredNextEpisodeRef = useRef<boolean>(false)
    const cancelledAutoAdvanceRef = useRef<boolean>(false)
    const hasPreloadedRef = useRef<boolean>(false)
    const lastManualSeekTimestampRef = useRef<number>(0)
    const lastAutoSkipSeekTimestampRef = useRef<number>(0)
    const preSkipPositionRef = useRef<number | null>(null)
    const skippedChaptersRef = useRef<Set<string>>(new Set())
    const marathonHandledByToggleRef = useRef<boolean>(false)
    const autoStartedFromOffsetRef = useRef<boolean>(false)

    // ── Stable config ref (decouples processTimeUpdates from closure deps) ──────
    const configRef = useRef({
        skipTimesOp: undefined as SkipWindow | undefined,
        skipTimesEd: undefined as SkipWindow | undefined,
        skipTimesRecap: undefined as SkipWindow | undefined,
        skipTimesPreview: undefined as SkipWindow | undefined,
        autoSkipIntroPref: false,
        autoSkipOutroPref: false,
        skipStepSecondsPref: 85,
        initialProgressSeconds: 0,
        isInitialProgressPending: false,
        chapters: [] as Chapter[],
        mediaFormat: undefined as string | undefined | null,
        isQueuePlayback: false,
        canAdvanceMedia: true,
        marathonMode: false,
        marathonAdvanceMode: false,
        hasNextEpisode: false,
        onNextEpisode: undefined as (() => void) | undefined,
        autoPlayNextEpisode: false,
        nextStreamUrl: undefined as string | undefined,
        nextEpisodeNumber: undefined as number | undefined,
        nextMediaId: undefined as number | null | undefined,
        nextMalId: undefined as number | null | undefined,
        nextMediaFormat: undefined as string | null | undefined,
        streamType: undefined as string | undefined,
        preloadStream: (() => {}) as (vars: { path: string; streamType: Mediastream_StreamType; audioStreamIndex: number; preferredAudioLang: string }) => void,
        queryClient: undefined as ReturnType<typeof useQueryClient> | undefined,
        clientId: undefined as string | undefined,
        malId: undefined as number | null | undefined,
        mediaId: undefined as number | null | undefined,
        episodeNumber: undefined as number | undefined,
        showCountdown: false,
        preferredAudioLang: undefined as string | undefined,
        onBeforeDirectAdvance: undefined as UsePlayerSkipProps["onBeforeDirectAdvance"],
        requestNextEpisodeTransition: undefined as UsePlayerSkipProps["requestNextEpisodeTransition"],
        requestOutroSkipTransition: undefined as UsePlayerSkipProps["requestOutroSkipTransition"],
        onCancelPendingTransition: undefined as UsePlayerSkipProps["onCancelPendingTransition"],
    })

    // Guard centralizado para auto-advance. Todas las fuentes (processTimeUpdates
    // secciones 3/6/9, countdown, videoEnded, click manual) pasan por aquí para
    // evitar invocaciones duplicadas y coordinar el fundido audiovisual.
    const tryAdvance = useCallback((options?: { ended?: boolean; isAutomatic?: boolean; completed?: boolean; onCancel?: () => void }) => {
        if (hasTriggeredNextEpisodeRef.current) return false
        if (!configRef.current.hasNextEpisode) return false
        const next = configRef.current.onNextEpisode
        if (!next) return false
        hasTriggeredNextEpisodeRef.current = true
        const completed = Boolean(options?.completed || options?.ended)
        const commit = () => {
            try {
                const v = videoRef.current
                if (v && !v.paused) v.pause()
                next()
            } catch (err) {
                console.error("[usePlayerSkip] onNextEpisode failed, resetting guard:", err)
                hasTriggeredNextEpisodeRef.current = false
            }
        }
        const requestTransition = configRef.current.requestNextEpisodeTransition
        if (requestTransition) {
            const started = requestTransition(commit, {
                ended: options?.ended,
                isAutomatic: options?.isAutomatic,
                completed,
                onCancel: () => {
                    hasTriggeredNextEpisodeRef.current = false
                    options?.onCancel?.()
                },
            })
            if (!started) {
                hasTriggeredNextEpisodeRef.current = false
                return false
            }
            return true
        }
        configRef.current.onBeforeDirectAdvance?.(completed ? { completed: true } : undefined)
        commit()
        return true
    }, [videoRef])
    // ── Dual ref+state pattern (avoids stale closures in hot callbacks) ─────────
    const [skipMode, setSkipMode, skipModeRef] = useMirroredState<"intro" | "outro" | "recap" | "preview" | null>(null)

    const [skipRemainingSeconds, setSkipRemainingSeconds, skipRemainingSecondsRef] = useMirroredState<number>(0)

    const [segmentProgress, setSegmentProgress, segmentProgressRef] = useMirroredState<number>(0)

    const [showNextEpisode, setShowNextEpisode, showNextEpisodeRef] = useMirroredState<boolean>(false)

    const [showAutoSkipToast, setShowAutoSkipToast] = useState<AutoSkipToastType | null>(null)

    const [activeChapter, setActiveChapter, activeChapterRef] = useMirroredState<string | null>(null)
    const [shouldPrestageNext, setShouldPrestageNext, shouldPrestageNextRef] = useMirroredState<boolean>(false)
    const [skipIncludesMergedOpRecap, setSkipIncludesMergedOpRecap, skipIncludesMergedOpRecapRef] = useMirroredState<boolean>(false)

    const [countdownSeconds, setCountdownSeconds] = useState(COUNTDOWN_START)
    const [showCountdown, setShowCountdown] = useState(false)
    const [videoEnded, setVideoEnded] = usePlayerVideoEnded(videoRef)

    // Al cambiar de episodio/replay (incluso mientras playableUrl es "" esperando al servidor),
    // limpiar shouldPrestageNext de inmediato para no pre-cargar Ep N+2 en t=0 de Ep N+1.
    const episodeIdentityKey = `${mediaId ?? ""}_${episodeNumber ?? ""}_${replayNonce}`
    const prevEpisodeIdentityRef = useRef(episodeIdentityKey)
    useLayoutEffect(() => {
        if (prevEpisodeIdentityRef.current !== episodeIdentityKey || !playableUrl) {
            prevEpisodeIdentityRef.current = episodeIdentityKey
            setShouldPrestageNext(false)
        }
    }, [episodeIdentityKey, playableUrl, setShouldPrestageNext])

    // ── Episode change reset ─────────────────────────────────────────────────────
    // When the orchestrator loads a new episode, playableUrl transitions "" → realUrl
    // while episodeNumber changes immediately. Keying the effect on episodeNumber alone
    // meant it ran during the "" phase (early return) and never re-ran once the real
    // URL arrived, so every flag stayed stale for the new episode. Depending on both
    // and deduping with a ref guarantees exactly one reset per episode+URL+replayNonce,
    // avoiding the double-reset ("" then realUrl) that cleared hasTriggeredNextEpisodeRef
    // prematurely.
    const lastResetKeyRef = useRef<string | null>(null)
    useLayoutEffect(() => {
        if (!playableUrl) return  // still in the loading phase — wait for real URL
        const resetKey = `${mediaId ?? ""}_${episodeNumber ?? ""}_${playableUrl}_${replayNonce}`
        if (lastResetKeyRef.current === resetKey) return
        pendingOpeningEndRef.current = null
        lastResetKeyRef.current = resetKey
        if (toastTimerRef.current) {
            clearTimeout(toastTimerRef.current)
            toastTimerRef.current = null
        }
        setShowAutoSkipToast(null)
        setActiveChapter(null)
        setShowNextEpisode(false)
        setSkipMode(null)
        setSkipIncludesMergedOpRecap(false)
        setShowCountdown(false)
        setCountdownSeconds(COUNTDOWN_START)
        setVideoEnded(false)
        hasAutoSkippedIntroRef.current = false
        hasAutoSkippedOutroRef.current = false
        hasAutoSkippedRecapRef.current = false
        preSkipPositionRef.current = null
        hasTriggeredNextEpisodeRef.current = false
        cancelledAutoAdvanceRef.current = false
        hasPreloadedRef.current = false
        lastManualSeekTimestampRef.current = 0
        lastAutoSkipSeekTimestampRef.current = 0
        autoStartedFromOffsetRef.current = false
        setShouldPrestageNext(false)
        skippedChaptersRef.current.clear()
    }, [mediaId, episodeNumber, playableUrl, replayNonce, setShowNextEpisode, setSkipMode, setSkipIncludesMergedOpRecap, setVideoEnded, setShouldPrestageNext, setActiveChapter]) // setters estables

    // ── Skip windows (AniSkip → chapter → series cache) + auto-learning ─────────
    const { skipTimesOp, skipTimesEd, skipTimesRecap, skipTimesPreview } = usePlayerSkipWindows({
        malId, mediaId, episodeNumber, duration, chapters, mediaFormat,
        // Una película no abre con el resumen del episodio anterior.
        drivePath: isMovie ? undefined : drivePath,
    })

    // ── Helpers ──────────────────────────────────────────────────────────────────
    const triggerToast = useCallback((type: AutoSkipToastType) => {
        setShowAutoSkipToast(type)
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
        toastTimerRef.current = setTimeout(() => setShowAutoSkipToast(null), 3000)
    }, [])

    const markCoveredChapters = useCallback((chaptersList: readonly Chapter[], start: number, end: number) => {
        for (const c of chaptersList) {
            if (c.startTime >= start - 0.5 && c.endTime <= end + 0.5) {
                skippedChaptersRef.current.add(getChapterSkipKey(c))
            }
        }
    }, [])

    // Proteger reanudación desde continuidad (> INTRO_START_SNAP_S) para no auto-saltar
    // la ventana de OP/recap/ED donde el usuario eligió retomar.
    useLayoutEffect(() => {
        if (!playableUrl) return
        if (!Number.isFinite(initialProgressSeconds) || initialProgressSeconds <= INTRO_START_SNAP_S) return
        const total = duration > 0 && Number.isFinite(duration) ? duration : Infinity
        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp,
            skipTimesRecap,
            chapters,
            total,
            mediaFormat,
        })
        if (unified && initialProgressSeconds >= unified.startTime && initialProgressSeconds < unified.endTime) {
            if (unified.includesOp) hasAutoSkippedIntroRef.current = true
            if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
        }
        if (
            unified?.standaloneRecap &&
            initialProgressSeconds >= unified.standaloneRecap.startTime &&
            initialProgressSeconds < unified.standaloneRecap.endTime
        ) {
            hasAutoSkippedRecapRef.current = true
        }
        const activeEd = resolveActiveEd(skipTimesEd, total, mediaFormat)
        if (activeEd && initialProgressSeconds >= activeEd.startTime && initialProgressSeconds < activeEd.endTime) {
            hasAutoSkippedOutroRef.current = true
        }
        const activeChap = findActiveChapter(chapters, initialProgressSeconds)
        if (activeChap) {
            skippedChaptersRef.current.add(getChapterSkipKey(activeChap))
        }
    }, [playableUrl, initialProgressSeconds, skipTimesOp, skipTimesRecap, skipTimesEd, chapters, duration, mediaFormat])

    /** Duración efectiva: video.duration si es finita, si no el prop `duration`
     * (ya saneado en player-core con la duración de ffprobe). Con Infinity/NaN,
     * resolveUnifiedOpeningWindow/resolveActiveEd generan ventanas inalcanzables y los skips mueren. */
    const getEffectiveTotal = useCallback((video: HTMLVideoElement): number => {
        const raw = video.duration
        if (Number.isFinite(raw) && raw > 0) return raw
        return duration
    }, [duration])

    /** Suppress auto-skip after any manual seek into a skip window */
    const checkManualSkipOverrides = useCallback((target: number) => {
        pendingOpeningEndRef.current = null
        configRef.current.onCancelPendingTransition?.()
        const video = videoRef.current
        if (!video) return
        const total = getEffectiveTotal(video)
        if (total > 0 && target < total - 5) {
            cancelledAutoAdvanceRef.current = false
        }

        lastManualSeekTimestampRef.current = Date.now()
        autoStartedFromOffsetRef.current = true

        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp,
            skipTimesRecap,
            chapters,
            total,
            mediaFormat,
        })
        if (unified && target >= unified.startTime && target < unified.endTime) {
            if (unified.includesOp) hasAutoSkippedIntroRef.current = true
            if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
        }
        if (
            unified?.standaloneRecap &&
            target >= unified.standaloneRecap.startTime &&
            target < unified.standaloneRecap.endTime
        ) {
            hasAutoSkippedRecapRef.current = true
        }

        const activeEd = resolveActiveEd(skipTimesEd, total, mediaFormat)
        if (activeEd && target >= activeEd.startTime && target < activeEd.endTime) {
            hasAutoSkippedOutroRef.current = true
        }
    }, [skipTimesOp, skipTimesEd, skipTimesRecap, chapters, videoRef, mediaFormat, getEffectiveTotal])

    const skipOutroInPlace = useCallback((video: HTMLVideoElement, curr: number, endTime: number) => {
        const total = getEffectiveTotal(video) || Infinity
        const target = extendOutroSkip(endTime, configRef.current.chapters, total, configRef.current.skipTimesPreview)
        const commit = () => {
            preSkipPositionRef.current = curr
            setVideoCurrentTime(video, target)
            lastManualSeekTimestampRef.current = Date.now()
            finishSeekToTarget(video, target, total)
            setSkipMode(null)
        }
        const requestTransition = configRef.current.requestOutroSkipTransition
        if (requestTransition) {
            const started = requestTransition(commit, {
                onReveal: () => triggerToast("outro"),
            })
            if (started) return
        }
        commit()
        triggerToast("outro")
    }, [getEffectiveTotal, setSkipMode, triggerToast])

    // ── Public skip actions ───────────────────────────────────────────────────────
    const skipOpening = useCallback(() => {
        const video = videoRef.current
        if (!video) return
        const dur = getEffectiveTotal(video) || Infinity

        let target = Math.max(0, Math.min(dur, video.currentTime + configRef.current.skipStepSecondsPref))

        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp,
            skipTimesRecap,
            chapters,
            total: dur,
            mediaFormat,
        })
        const standaloneRecap = unified?.standaloneRecap
        const inUnified = Boolean(
            unified &&
            video.currentTime < unified.endTime &&
            (unified.includesOp ? video.currentTime >= unified.startTime - 20 : video.currentTime >= unified.startTime)
        )
        const inStandaloneRecap = Boolean(
            standaloneRecap &&
            video.currentTime >= standaloneRecap.startTime &&
            video.currentTime < standaloneRecap.endTime
        )

        if (inUnified && unified) {
            target = unified.endTime
        } else if (inStandaloneRecap && standaloneRecap) {
            target = standaloneRecap.endTime
        } else {
            const preview = findActivePreview(chapters, video.currentTime, dur) ??
                (skipTimesPreview && skipTimesPreview.endTime <= dur && video.currentTime >= skipTimesPreview.startTime && video.currentTime < skipTimesPreview.endTime
                    ? { name: "Preview", startTime: skipTimesPreview.startTime, endTime: Math.min(dur, skipTimesPreview.endTime) }
                    : undefined)
            if (preview) {
                target = preview.endTime
            } else {
                const activeEd = resolveActiveEd(skipTimesEd, dur, mediaFormat)
                if (activeEd && video.currentTime < activeEd.endTime && video.currentTime >= activeEd.startTime - 20) {
                    target = extendOutroSkip(activeEd.endTime, chapters, dur, skipTimesPreview)
                }
            }
        }

        checkManualSkipOverrides(target)
        if (inUnified && unified) {
            if (unified.includesOp) hasAutoSkippedIntroRef.current = true
            if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
            markCoveredChapters(chapters, unified.startTime, unified.endTime)
            if (unified.includesOp && !unified.includesRecap) {
                pendingOpeningEndRef.current = { endTime: target, setAtMs: Date.now() }
            }
        } else if (inStandaloneRecap && standaloneRecap) {
            hasAutoSkippedRecapRef.current = true
            markCoveredChapters(chapters, standaloneRecap.startTime, standaloneRecap.endTime)
        }
        setVideoCurrentTime(video, target)
        lastManualSeekTimestampRef.current = Date.now()
        finishSeekToTarget(video, target, dur)
        triggerControlsVisibility()
    }, [videoRef, skipTimesOp, skipTimesEd, skipTimesRecap, skipTimesPreview, chapters, getEffectiveTotal, mediaFormat, triggerControlsVisibility, checkManualSkipOverrides, markCoveredChapters])

    const undoSkip = useCallback(() => {
        const video = videoRef.current
        if (!video || preSkipPositionRef.current === null) return
        checkManualSkipOverrides(preSkipPositionRef.current)
        setVideoCurrentTime(video, preSkipPositionRef.current)
        lastManualSeekTimestampRef.current = Date.now()
        video.play().catch(() => {})
        triggerControlsVisibility()
        setShowAutoSkipToast(null)
    }, [videoRef, triggerControlsVisibility, checkManualSkipOverrides])

    const handleSetAutoSkipIntro = useCallback((val: boolean) => {
        setAutoSkipIntro(val)
        const video = videoRef.current
        if (!video || !val) return
        const curr = video.currentTime
        const total = getEffectiveTotal(video)
        const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp,
            skipTimesRecap,
            chapters,
            total: effectiveTotal,
            mediaFormat,
        })
        if (unified && unified.canAutoSkip && curr >= unified.startTime && curr < unified.endTime) {
            if (unified.includesOp) hasAutoSkippedIntroRef.current = true
            if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
            markCoveredChapters(chapters, unified.startTime, unified.endTime)
            pendingOpeningEndRef.current = (unified.includesOp && !unified.includesRecap)
                ? { endTime: unified.endTime, setAtMs: Date.now() }
                : null
            setVideoCurrentTime(video, unified.endTime)
            lastAutoSkipSeekTimestampRef.current = Date.now()
            video.play().catch(() => {})
            setSkipMode(null)
            setSkipIncludesMergedOpRecap(false)
            return
        }
        const standalone = unified?.standaloneRecap
        if (standalone && shouldAutoSkip(standalone.source) && curr >= standalone.startTime && curr < standalone.endTime) {
            hasAutoSkippedRecapRef.current = true
            markCoveredChapters(chapters, standalone.startTime, standalone.endTime)
            setVideoCurrentTime(video, standalone.endTime)
            lastAutoSkipSeekTimestampRef.current = Date.now()
            video.play().catch(() => {})
            setSkipMode(null)
            setSkipIncludesMergedOpRecap(false)
        }
    }, [videoRef, setAutoSkipIntro, skipTimesOp, skipTimesRecap, chapters, setSkipMode, setSkipIncludesMergedOpRecap, getEffectiveTotal, mediaFormat, markCoveredChapters])

    const handleSetAutoSkipOutro = useCallback((val: boolean) => {
        setAutoSkipOutro(val)
        const video = videoRef.current
        if (!video || !val) return
        const curr = video.currentTime
        const total = getEffectiveTotal(video)
        // Only act on outro, not inside intro window
        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp,
            skipTimesRecap,
            chapters,
            total,
            mediaFormat,
        })
        if (unified && curr < unified.endTime) return
        const activeEd = resolveActiveEd(skipTimesEd, total, mediaFormat)
        if (activeEd && curr >= activeEd.startTime && curr < activeEd.endTime) {
            const advances = shouldOutroAdvanceToNext({
                marathonMode: marathonAdvanceMode,
                autoSkipOutroPref: true,
                autoPlayNextEpisode,
                hasNextEpisode,
                hasOnNext: !!onNextEpisode,
                mediaFormat,
                isQueuePlayback,
                chapters,
                edEnd: activeEd.endTime,
            })
            if (advances) {
                tryAdvance({
                    isAutomatic: false,
                    completed: true,
                    onCancel: () => {
                        hasAutoSkippedOutroRef.current = true
                        cancelledAutoAdvanceRef.current = true
                    },
                })
                return
            }
            hasAutoSkippedOutroRef.current = true
            skipOutroInPlace(video, curr, activeEd.endTime)
        }
    }, [videoRef, setAutoSkipOutro, skipTimesOp, skipTimesRecap, skipTimesEd, chapters, getEffectiveTotal, mediaFormat, marathonAdvanceMode, autoPlayNextEpisode, hasNextEpisode, onNextEpisode, isQueuePlayback, tryAdvance, skipOutroInPlace])

    const handleSetMarathonMode = useCallback((val: boolean) => {
        if (isMovieFormat(mediaFormat)) return
        const wasMarathon = configRef.current.marathonMode
        usePlayerStore.setState({ marathonMode: val })
        if (!val) {
            marathonHandledByToggleRef.current = false
            return
        }
        if (!wasMarathon) {
            marathonHandledByToggleRef.current = true
        }
        autoStartedFromOffsetRef.current = true

        const video = videoRef.current
        if (!video) return
        
        hasAutoSkippedIntroRef.current = false
        hasAutoSkippedOutroRef.current = false
        hasAutoSkippedRecapRef.current = false
        cancelledAutoAdvanceRef.current = false

        const curr = video.currentTime
        const total = getEffectiveTotal(video)
        const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp,
            skipTimesRecap,
            chapters,
            total: effectiveTotal,
            mediaFormat,
        })

        if (unified && curr >= unified.startTime && curr < unified.endTime && unified.canAutoSkip) {
            if (unified.includesOp) hasAutoSkippedIntroRef.current = true
            if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
            markCoveredChapters(chapters, unified.startTime, unified.endTime)
            pendingOpeningEndRef.current = (unified.includesOp && !unified.includesRecap)
                ? { endTime: unified.endTime, setAtMs: Date.now() }
                : null
            preSkipPositionRef.current = curr
            setVideoCurrentTime(video, unified.endTime)
            lastAutoSkipSeekTimestampRef.current = Date.now()
            finishSeekToTarget(video, unified.endTime, effectiveTotal)
            setSkipMode(null)
            setSkipIncludesMergedOpRecap(false)
            triggerToast(unified.includesMergedOpRecap ? "intro-recap" : unified.includesRecap ? "recap" : "intro")
            return
        }

        const standalone = unified?.standaloneRecap
        if (standalone && curr >= standalone.startTime && curr < standalone.endTime && shouldAutoSkip(standalone.source)) {
            hasAutoSkippedRecapRef.current = true
            markCoveredChapters(chapters, standalone.startTime, standalone.endTime)
            preSkipPositionRef.current = curr
            setVideoCurrentTime(video, standalone.endTime)
            lastAutoSkipSeekTimestampRef.current = Date.now()
            finishSeekToTarget(video, standalone.endTime, effectiveTotal)
            setSkipMode(null)
            setSkipIncludesMergedOpRecap(false)
            triggerToast("recap")
            return
        }

        const preview = findActivePreview(chapters, curr, effectiveTotal) ??
            (skipTimesPreview && skipTimesPreview.endTime <= effectiveTotal + 2 && curr >= skipTimesPreview.startTime && curr < skipTimesPreview.endTime
                ? { name: "Preview", startTime: skipTimesPreview.startTime, endTime: Math.min(effectiveTotal, skipTimesPreview.endTime) }
                : undefined)
        if (preview) {
            const key = getChapterSkipKey(preview)
            const previewAdvances = shouldPreviewAdvanceToNext({
                marathonMode: canAdvanceMedia,
                autoSkipOutroPref,
                autoPlayNextEpisode,
                hasNextEpisode,
                hasOnNext: !!onNextEpisode,
                mediaFormat,
                isQueuePlayback,
                chapters,
                total,
                previewEnd: preview.endTime,
            })
            if (previewAdvances) {
                tryAdvance({
                    isAutomatic: false,
                    completed: true,
                    onCancel: () => {
                        skippedChaptersRef.current.add(key)
                        cancelledAutoAdvanceRef.current = true
                    },
                })
                return
            }
            skippedChaptersRef.current.add(key)
            preSkipPositionRef.current = curr
            setVideoCurrentTime(video, preview.endTime)
            lastAutoSkipSeekTimestampRef.current = Date.now()
            finishSeekToTarget(video, preview.endTime, effectiveTotal)
            setSkipMode(null)
            setSkipIncludesMergedOpRecap(false)
            triggerToast("segment")
            return
        }

        // 2. En el outro confiable o muy cerca del final: en maratón se avanza directo al
        //    siguiente episodio (mismo criterio que las secciones 6 y 9 de
        //    processTimeUpdates). Si es el último episodio, se salta el outro.
        const activeEd = resolveActiveEd(skipTimesEd, total, mediaFormat)
        const inEd = !!activeEd && curr >= activeEd.startTime && curr < activeEd.endTime && shouldAutoSkipOutro(activeEd.source)
        const nearEnd = total > 0 && total - curr <= 3
        const canAdvance = hasNextEpisode && !!onNextEpisode && canAdvanceMedia
        if ((inEd || nearEnd || video.ended) && canAdvance) {
            tryAdvance({
                isAutomatic: false,
                ended: video.ended,
                completed: true,
                onCancel: () => {
                    hasAutoSkippedOutroRef.current = true
                    cancelledAutoAdvanceRef.current = true
                },
            })
            return
        }
        if (inEd && activeEd) {
            hasAutoSkippedOutroRef.current = true
            skipOutroInPlace(video, curr, activeEd.endTime)
        }
    }, [videoRef, skipTimesOp, skipTimesEd, skipTimesRecap, skipTimesPreview, chapters, mediaFormat, isQueuePlayback, canAdvanceMedia, autoSkipOutroPref, autoPlayNextEpisode, hasNextEpisode, onNextEpisode, setSkipMode, setSkipIncludesMergedOpRecap, getEffectiveTotal, tryAdvance, triggerToast, skipOutroInPlace, markCoveredChapters])

    const handleSkipIntro = useCallback(() => {
        const video = videoRef.current
        if (!video) return
        const curr = video.currentTime
        const total = getEffectiveTotal(video)
        const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp,
            skipTimesRecap,
            chapters,
            total: effectiveTotal,
            mediaFormat,
        })
        const standalone = unified?.standaloneRecap
        const activeEd = resolveActiveEd(skipTimesEd, total, mediaFormat)
        const inUnified = Boolean(unified && curr >= unified.startTime && curr < unified.endTime)
        const inStandaloneRecap = Boolean(standalone && curr >= standalone.startTime && curr < standalone.endTime)
        const inEd = Boolean(activeEd && curr >= activeEd.startTime && curr < activeEd.endTime)
        const unifiedMode = unified
            ? (unified.includesOp && (!unified.recapWindow || (unified.opWindow && unified.opWindow.startTime <= unified.recapWindow.startTime)) ? "intro" : "recap")
            : "intro"
        const activeMode = skipMode || (inUnified ? unifiedMode : inStandaloneRecap ? "recap" : inEd ? "outro" : (curr < 120 ? "intro" : "outro"))

        if (activeMode === "preview") {
            const preview = findActivePreview(chapters, curr, effectiveTotal) ??
                (skipTimesPreview && skipTimesPreview.endTime <= effectiveTotal + 2 && curr >= skipTimesPreview.startTime && curr < skipTimesPreview.endTime
                    ? { name: "Preview", startTime: skipTimesPreview.startTime, endTime: Math.min(effectiveTotal, skipTimesPreview.endTime) }
                    : undefined)
            if (!preview) return
            skippedChaptersRef.current.add(getChapterSkipKey(preview))
            setVideoCurrentTime(video, preview.endTime)
            lastManualSeekTimestampRef.current = Date.now()
            finishSeekToTarget(video, preview.endTime, effectiveTotal)
            setSkipMode(null)
            return
        } else if (activeMode === "intro" || activeMode === "recap") {
            if (inUnified && unified) {
                if (unified.includesOp) hasAutoSkippedIntroRef.current = true
                if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
                markCoveredChapters(chapters, unified.startTime, unified.endTime)
                pendingOpeningEndRef.current = (unified.includesOp && !unified.includesRecap)
                ? { endTime: unified.endTime, setAtMs: Date.now() }
                : null
                setVideoCurrentTime(video, unified.endTime)
                lastManualSeekTimestampRef.current = Date.now()
                autoStartedFromOffsetRef.current = true
                finishSeekToTarget(video, unified.endTime, effectiveTotal)
                setSkipMode(null)
                setSkipIncludesMergedOpRecap(false)
                return
            }
            if (inStandaloneRecap && standalone) {
                hasAutoSkippedRecapRef.current = true
                markCoveredChapters(chapters, standalone.startTime, standalone.endTime)
                pendingOpeningEndRef.current = null
                setVideoCurrentTime(video, standalone.endTime)
                lastManualSeekTimestampRef.current = Date.now()
                autoStartedFromOffsetRef.current = true
                finishSeekToTarget(video, standalone.endTime, effectiveTotal)
                setSkipMode(null)
                setSkipIncludesMergedOpRecap(false)
                return
            }
            return
        } else {
            if (!activeEd || !(curr >= activeEd.startTime && curr < activeEd.endTime)) return
            if (hasNextEpisode && onNextEpisode && canAdvanceMedia) {
                tryAdvance({ isAutomatic: false, ended: video.ended, completed: true })
                return
            }
            hasAutoSkippedOutroRef.current = true
            skipOutroInPlace(video, curr, activeEd.endTime)
            return
        }
    }, [videoRef, skipMode, skipTimesOp, skipTimesEd, skipTimesRecap, skipTimesPreview, chapters, setSkipMode, setSkipIncludesMergedOpRecap, mediaFormat, canAdvanceMedia, getEffectiveTotal, hasNextEpisode, onNextEpisode, tryAdvance, skipOutroInPlace, markCoveredChapters])

    // ─────────────────────────────────────────────────────────────────────────────
    // processTimeUpdates — called on every timeupdate event from the video element
    // Split into focused sub-sections for clarity.
    // ─────────────────────────────────────────────────────────────────────────────
    // D5: configRef.current se asignaba directamente en el cuerpo del render,
    // lo cual es un anti-patrón en React (los renders pueden ser interrumpidos
    // o repetidos en modo concurrente / StrictMode). useLayoutEffect garantiza
    // que la mutación ocurre sincrónicamente después del commit, antes de que
    // el navegador pinte, y nunca en medio de un render interrumpido.
    useLayoutEffect(() => {
        configRef.current = {
            skipTimesOp,
            skipTimesEd,
            skipTimesRecap,
            skipTimesPreview,
            // Maratón fuerza el salto de intro y créditos (ver processTimeUpdates). El avance
            // automático al terminar el episodio sigue igual (ver tryAdvance más abajo).
            autoSkipIntroPref,
            autoSkipOutroPref,
            skipStepSecondsPref,
            initialProgressSeconds,
            isInitialProgressPending,
            chapters,
            mediaFormat,
            isQueuePlayback,
            canAdvanceMedia,
            marathonMode,
            marathonAdvanceMode,
            hasNextEpisode,
            onNextEpisode,
            autoPlayNextEpisode,
            nextStreamUrl,
            nextEpisodeNumber,
            nextMediaId,
            nextMalId,
            nextMediaFormat,
            streamType,
            preloadStream,
            queryClient,
            clientId,
            malId,
            mediaId,
            episodeNumber,
            showCountdown,
            preferredAudioLang,
            onBeforeDirectAdvance,
            requestNextEpisodeTransition,
            requestOutroSkipTransition,
            onCancelPendingTransition,
        }
    }, [
        skipTimesOp,
        skipTimesEd,
        skipTimesRecap,
        skipTimesPreview,
        autoSkipIntroPref,
        autoSkipOutroPref,
        skipStepSecondsPref,
        initialProgressSeconds,
        isInitialProgressPending,
        chapters,
        mediaFormat,
        isQueuePlayback,
        canAdvanceMedia,
        marathonMode,
        marathonAdvanceMode,
        hasNextEpisode,
        onNextEpisode,
        autoPlayNextEpisode,
        nextStreamUrl,
        nextEpisodeNumber,
        nextMediaId,
        nextMalId,
        nextMediaFormat,
        streamType,
        preloadStream,
        queryClient,
        clientId,
        malId,
        mediaId,
        episodeNumber,
        showCountdown,
        preferredAudioLang,
        onBeforeDirectAdvance,
        requestNextEpisodeTransition,
        requestOutroSkipTransition,
        onCancelPendingTransition,
    ])

    const processTimeUpdates = useCallback((curr: number, total: number) => {
        const video = videoRef.current
        if (!video) return
        if (typeof video.readyState === "number" && video.readyState < 1) return

        const cfg = configRef.current
        const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
        const preview = findActivePreview(cfg.chapters, curr, effectiveTotal) ??
            (cfg.skipTimesPreview && cfg.skipTimesPreview.endTime <= effectiveTotal + 2 && curr >= cfg.skipTimesPreview.startTime && curr < cfg.skipTimesPreview.endTime
                ? { name: "Preview", startTime: cfg.skipTimesPreview.startTime, endTime: Math.min(effectiveTotal, cfg.skipTimesPreview.endTime) }
                : undefined)
        const recap = cfg.skipTimesRecap
        const unified = preview
            ? undefined
            : resolveUnifiedOpeningWindow({
                skipTimesOp: cfg.skipTimesOp,
                skipTimesRecap: recap,
                chapters: cfg.chapters,
                total,
                mediaFormat: cfg.mediaFormat,
            })
        const activeEd = preview ? undefined : resolveActiveEd(cfg.skipTimesEd, total, cfg.mediaFormat)

        // ── 1. Seek cooldown guard ─────────────────────────────────────────────
        const nowMs = Date.now()
        const inManualCooldown = nowMs - lastManualSeekTimestampRef.current < SEEK_COOLDOWN_MS
        const inAutoSkipCooldown = nowMs - lastAutoSkipSeekTimestampRef.current < SEEK_COOLDOWN_MS
        const lateRecapSource = unified?.includesMergedOpRecap ? unified.recapWindow : unified?.standaloneRecap
        const hasPendingMergedHalf =
            Boolean(unified?.includesMergedOpRecap && curr >= unified.startTime && curr < unified.endTime) &&
            hasAutoSkippedIntroRef.current !== hasAutoSkippedRecapRef.current
        const allowLateAdjacentRecap =
            !inManualCooldown &&
            inAutoSkipCooldown &&
            (cfg.marathonMode || cfg.autoSkipIntroPref) &&
            (hasPendingMergedHalf ||
                (hasAutoSkippedIntroRef.current &&
                    !hasAutoSkippedRecapRef.current &&
                    Boolean(lateRecapSource && curr >= lateRecapSource.startTime && curr < lateRecapSource.endTime)))
        if (inManualCooldown || (inAutoSkipCooldown && !allowLateAdjacentRecap)) {
            if (cfg.chapters.length > 0) {
                const chap = findActiveChapter(cfg.chapters, curr)
                const name = chap ? chap.name : null
                if (activeChapterRef.current !== name) setActiveChapter(name)
            }
            return
        }

        // ── 2. Active chapter detection ────────────────────────────────────────
        if (cfg.chapters.length > 0) {
            const chap = findActiveChapter(cfg.chapters, curr)
            const name = chap ? chap.name : null
            if (activeChapterRef.current !== name) setActiveChapter(name)
        }

        // Si ya hay un avance en curso (fade-out o loading), no iniciar saltos ni countdowns.
        if (hasTriggeredNextEpisodeRef.current) return

        // Si HLS/Direct arrancó directamente en autoStartOffset (keyframe cercano), marcar intro/recap como saltados.
        if (!autoStartedFromOffsetRef.current && !cfg.isInitialProgressPending) {
            autoStartedFromOffsetRef.current = true
            if (cfg.initialProgressSeconds <= INTRO_START_SNAP_S && (cfg.autoSkipIntroPref || cfg.marathonMode)) {
                const startOff = computeAutoStartOffset({
                    enabled: true,
                    skipTimesOp: cfg.skipTimesOp,
                    skipTimesRecap: recap,
                    chapters: cfg.chapters,
                    duration: total,
                    mediaFormat: cfg.mediaFormat,
                })
                if (startOff > 0 && curr >= Math.max(INTRO_START_SNAP_S, startOff - 5) && curr <= startOff + 2) {
                    if (unified) {
                        if (unified.includesOp && shouldAutoSkip(unified.opWindow?.source ?? unified.source)) {
                            hasAutoSkippedIntroRef.current = true
                        }
                        if (unified.includesRecap && curr <= unified.endTime + 2) {
                            hasAutoSkippedRecapRef.current = true
                        }
                        if (!unified.includesRecap || curr >= unified.endTime - 5) {
                            markCoveredChapters(cfg.chapters, unified.startTime, unified.endTime)
                        }
                    }
                    if (unified?.standaloneRecap && curr <= unified.standaloneRecap.endTime + 2) {
                        hasAutoSkippedRecapRef.current = true
                        if (curr >= unified.standaloneRecap.endTime - 5) {
                            markCoveredChapters(cfg.chapters, unified.standaloneRecap.startTime, unified.standaloneRecap.endTime)
                        }
                    }
                }
            }
        }

        // ── 3. Reset auto-skip flags when before windows ───────────────────────
        if (unified && curr < unified.startTime) {
            if (unified.includesOp) hasAutoSkippedIntroRef.current = false
            if (unified.includesRecap) hasAutoSkippedRecapRef.current = false
        }
        if (unified?.standaloneRecap && curr < unified.standaloneRecap.startTime) {
            hasAutoSkippedRecapRef.current = false
        }
        if (activeEd && curr < activeEd.startTime) {
            hasAutoSkippedOutroRef.current = false
        }

        // ── 4. Unified opening window (OP + contiguous/<=15s Recap) ────────────
        const pending = pendingOpeningEndRef.current
        const pendingExpired =
            pending !== null &&
            (nowMs - pending.setAtMs > PENDING_OPENING_CONTINUE_MAX_AGE_MS ||
                curr > pending.endTime + PENDING_OPENING_CONTINUE_MAX_ADVANCE_S)
        const continueOpeningSkip =
            pending !== null &&
            !pendingExpired &&
            unified !== undefined &&
            unified.includesRecap &&
            unified.endTime > pending.endTime &&
            curr >= pending.endTime - 5 &&
            curr < unified.endTime
        // Margen de 5s para no invalidar la continuación por un seek a keyframe previo al fin del OP.
        // Expirar tras 10s para no auto-saltar en mitad del resumen cuando autoSkipIntro está apagado
        // y la placa del título llega tarde.
        if (pending !== null && (pendingExpired || curr < pending.endTime - 5 || (unified?.includesRecap && curr >= unified.endTime))) {
            pendingOpeningEndRef.current = null
        }

        let inOpeningSegment = false
        if (unified && curr >= unified.startTime && curr < unified.endTime) {
            inOpeningSegment = true
            const alreadySkippedUnified = unified.includesMergedOpRecap
                ? hasAutoSkippedIntroRef.current && hasAutoSkippedRecapRef.current
                : unified.includesRecap
                    ? hasAutoSkippedRecapRef.current
                    : hasAutoSkippedIntroRef.current

            if (!cfg.isInitialProgressPending && (cfg.marathonMode || cfg.autoSkipIntroPref || continueOpeningSkip) && !alreadySkippedUnified && (unified.canAutoSkip || continueOpeningSkip)) {
                const wasIntroSkipped = hasAutoSkippedIntroRef.current
                const wasRecapSkipped = hasAutoSkippedRecapRef.current
                const toastType: AutoSkipToastType = unified.includesMergedOpRecap
                    ? (!wasIntroSkipped && !wasRecapSkipped
                        ? "intro-recap"
                        : !wasRecapSkipped
                            ? "recap"
                            : "intro")
                    : unified.includesRecap
                        ? "recap"
                        : "intro"

                pendingOpeningEndRef.current = null
                if (unified.includesOp) hasAutoSkippedIntroRef.current = true
                if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
                markCoveredChapters(cfg.chapters, unified.startTime, unified.endTime)
                preSkipPositionRef.current = curr
                setVideoCurrentTime(video, unified.endTime)
                lastAutoSkipSeekTimestampRef.current = Date.now()
                video.play().catch(() => {})
                setSkipMode(null)
                setSkipIncludesMergedOpRecap(false)
                triggerToast(toastType)
                return
            }

            const { remaining, progress: rawProgress } = getSegmentStatus(curr, unified.startTime, unified.endTime)
            const progress = Math.round(rawProgress)
            const desiredMode: "intro" | "recap" = unified.includesOp && (!unified.recapWindow || (unified.opWindow && unified.opWindow.startTime <= unified.recapWindow.startTime))
                ? "intro"
                : "recap"
            if (skipModeRef.current !== desiredMode) setSkipMode(desiredMode)
            if (skipIncludesMergedOpRecapRef.current !== unified.includesMergedOpRecap) {
                setSkipIncludesMergedOpRecap(unified.includesMergedOpRecap)
            }
            if (skipRemainingSecondsRef.current !== remaining) setSkipRemainingSeconds(remaining)
            if (segmentProgressRef.current !== progress) setSegmentProgress(progress)
        } else {
            // ── 5. Standalone Recap (separated from OP by >15s or story chapter) ───
            const standaloneRecap = unified?.standaloneRecap
            if (standaloneRecap && curr >= standaloneRecap.startTime && curr < standaloneRecap.endTime) {
                inOpeningSegment = true
                if (!cfg.isInitialProgressPending && (cfg.marathonMode || cfg.autoSkipIntroPref) && !hasAutoSkippedRecapRef.current && shouldAutoSkip(standaloneRecap.source)) {
                    hasAutoSkippedRecapRef.current = true
                    markCoveredChapters(cfg.chapters, standaloneRecap.startTime, standaloneRecap.endTime)
                    preSkipPositionRef.current = curr
                    setVideoCurrentTime(video, standaloneRecap.endTime)
                    lastAutoSkipSeekTimestampRef.current = Date.now()
                    video.play().catch(() => {})
                    setSkipMode(null)
                    setSkipIncludesMergedOpRecap(false)
                    triggerToast("recap")
                    return
                }
                const { remaining, progress: rawProgress } = getSegmentStatus(curr, standaloneRecap.startTime, standaloneRecap.endTime)
                const progress = Math.round(rawProgress)
                if (skipModeRef.current !== "recap") setSkipMode("recap")
                if (skipIncludesMergedOpRecapRef.current) setSkipIncludesMergedOpRecap(false)
                if (skipRemainingSecondsRef.current !== remaining) setSkipRemainingSeconds(remaining)
                if (segmentProgressRef.current !== progress) setSegmentProgress(progress)
            } else if (skipModeRef.current === "intro" || skipModeRef.current === "recap") {
                setSkipMode(null)
                if (skipIncludesMergedOpRecapRef.current) setSkipIncludesMergedOpRecap(false)
            }
        }

        if (!inOpeningSegment && preview) {
            const key = getChapterSkipKey(preview)
            if (!cfg.isInitialProgressPending && (cfg.autoSkipOutroPref || cfg.marathonMode) && !skippedChaptersRef.current.has(key)) {
                const previewAdvances = shouldPreviewAdvanceToNext({
                    marathonMode: cfg.marathonAdvanceMode,
                    autoSkipOutroPref: cfg.autoSkipOutroPref,
                    autoPlayNextEpisode: cfg.autoPlayNextEpisode,
                    hasNextEpisode: cfg.hasNextEpisode,
                    hasOnNext: !!cfg.onNextEpisode,
                    mediaFormat: cfg.mediaFormat,
                    isQueuePlayback: cfg.isQueuePlayback,
                    chapters: cfg.chapters,
                    total,
                    previewEnd: preview.endTime,
                })
                if (previewAdvances) {
                    tryAdvance({
                        isAutomatic: true,
                        completed: true,
                        onCancel: () => {
                            skippedChaptersRef.current.add(key)
                            cancelledAutoAdvanceRef.current = true
                        },
                    })
                    return
                }
                skippedChaptersRef.current.add(key)
                preSkipPositionRef.current = curr
                setVideoCurrentTime(video, preview.endTime)
                lastAutoSkipSeekTimestampRef.current = Date.now()
                finishSeekToTarget(video, preview.endTime, effectiveTotal)
                setSkipMode(null)
                setSkipIncludesMergedOpRecap(false)
                triggerToast("segment")
                return
            }
            const { remaining, progress: rawProgress } = getSegmentStatus(curr, preview.startTime, preview.endTime)
            const progress = Math.round(rawProgress)
            if (skipModeRef.current !== "preview") setSkipMode("preview")
            if (skipIncludesMergedOpRecapRef.current) setSkipIncludesMergedOpRecap(false)
            if (skipRemainingSecondsRef.current !== remaining) setSkipRemainingSeconds(remaining)
            if (segmentProgressRef.current !== progress) setSegmentProgress(progress)
        } else if (skipModeRef.current === "preview") {
            setSkipMode(null)
        }

        if (!inOpeningSegment && cfg.chapters.length > 0 && !cfg.isInitialProgressPending) {
            const skippable = findSkippableChapter(cfg.chapters.filter(c => !isRecapChapter(c) && !isPreviewChapter(c)), curr, skippedChaptersRef.current, {
                // Maratón fuerza intro y créditos, y salta resumen/recap/eyecatch.
                autoSkipIntroPref: cfg.autoSkipIntroPref || cfg.marathonMode,
                autoSkipOutroPref: cfg.autoSkipOutroPref || cfg.marathonMode,
                skipIntermediates: cfg.autoSkipIntroPref || cfg.marathonMode,
            })
            if (skippable) {
                skippedChaptersRef.current.add(getChapterSkipKey(skippable))
                // Créditos por capítulo en maratón o con autoSkipOutro: mismo avance directo que la sección 6.
                if (isOutroChapter(skippable)) {
                    const outroAdvances = shouldOutroAdvanceToNext({
                        marathonMode: cfg.marathonAdvanceMode,
                        autoSkipOutroPref: cfg.autoSkipOutroPref,
                        autoPlayNextEpisode: cfg.autoPlayNextEpisode,
                        hasNextEpisode: cfg.hasNextEpisode,
                        hasOnNext: !!cfg.onNextEpisode,
                        mediaFormat: cfg.mediaFormat,
                        isQueuePlayback: cfg.isQueuePlayback,
                        chapters: cfg.chapters,
                        edEnd: skippable.endTime,
                    })
                    if (outroAdvances) {
                        tryAdvance({
                            isAutomatic: true,
                            completed: true,
                            onCancel: () => {
                                hasAutoSkippedOutroRef.current = true
                                cancelledAutoAdvanceRef.current = true
                            },
                        })
                        return
                    } else {
                        hasAutoSkippedOutroRef.current = true
                        skipOutroInPlace(video, curr, skippable.endTime)
                        return
                    }
                }
                // Guardar la posición para que "Deshacer" vuelva al inicio del capítulo.
                preSkipPositionRef.current = curr
                if (isIntroChapter(skippable)) {
                    const chapUnified = resolveUnifiedOpeningWindow({
                        skipTimesOp: { startTime: skippable.startTime, endTime: skippable.endTime, source: "chapters" },
                        skipTimesRecap: recap,
                        chapters: cfg.chapters,
                        total,
                        mediaFormat: cfg.mediaFormat,
                        allowHeuristicFallback: false,
                    })
                    const target = chapUnified ? chapUnified.endTime : skippable.endTime
                    hasAutoSkippedIntroRef.current = true
                    if (chapUnified?.includesRecap) {
                        hasAutoSkippedRecapRef.current = true
                    }
                    if (chapUnified) {
                        markCoveredChapters(cfg.chapters, chapUnified.startTime, chapUnified.endTime)
                    }
                    setVideoCurrentTime(video, target)
                    lastAutoSkipSeekTimestampRef.current = Date.now()
                    video.play().catch(() => {})
                    triggerToast(chapUnified?.includesMergedOpRecap ? "intro-recap" : "intro")
                    return
                } else {
                    setVideoCurrentTime(video, skippable.endTime)
                }
                lastAutoSkipSeekTimestampRef.current = Date.now()
                video.play().catch(() => {})
                triggerToast("segment")
                return
            }
        }

        // ── 6. ED / Outro window ───────────────────────────────────────────────
        if (!inOpeningSegment && activeEd) {
            const { startTime, endTime, source } = activeEd
            const inWindow = curr >= startTime && curr < endTime
            
            if (!cfg.isInitialProgressPending && (cfg.autoSkipOutroPref || cfg.marathonAdvanceMode) && inWindow && !hasAutoSkippedOutroRef.current && shouldAutoSkipOutro(source)) {
                const outroAdvances = shouldOutroAdvanceToNext({
                    marathonMode: cfg.marathonAdvanceMode,
                    autoSkipOutroPref: cfg.autoSkipOutroPref,
                    autoPlayNextEpisode: cfg.autoPlayNextEpisode,
                    hasNextEpisode: cfg.hasNextEpisode,
                    hasOnNext: !!cfg.onNextEpisode,
                    mediaFormat: cfg.mediaFormat,
                    isQueuePlayback: cfg.isQueuePlayback,
                    chapters: cfg.chapters,
                    edEnd: endTime,
                })
                if (outroAdvances) {
                    tryAdvance({
                        isAutomatic: true,
                        completed: true,
                        onCancel: () => {
                            hasAutoSkippedOutroRef.current = true
                            cancelledAutoAdvanceRef.current = true
                        },
                    })
                    return
                }

                hasAutoSkippedOutroRef.current = true
                skipOutroInPlace(video, curr, endTime)
                return
            }
            
            if (inWindow && curr >= startTime) {
                const { remaining, progress: rawProgress } = getSegmentStatus(curr, startTime, endTime)
                const progress = Math.round(rawProgress)
                if (skipModeRef.current !== "outro") setSkipMode("outro")
                if (skipIncludesMergedOpRecapRef.current) setSkipIncludesMergedOpRecap(false)
                if (skipRemainingSecondsRef.current !== remaining) setSkipRemainingSeconds(remaining)
                if (segmentProgressRef.current !== progress) setSegmentProgress(progress)
            } else if (skipModeRef.current === "outro") {
                setSkipMode(null)
            }
        }

        // ── 7. Next-episode preload ────────────────────────────────────────────
        const nearEnd = isNearEnd(total, curr, activeEd?.startTime)
        if (cfg.nextStreamUrl && !hasPreloadedRef.current && nearEnd) {
            hasPreloadedRef.current = true

            const resolvedStreamType = (
                cfg.streamType === "transcode" || cfg.streamType === "optimized"
                    ? cfg.streamType
                    : "direct"
            ) as Mediastream_StreamType

            // Warm the NEXT episode via the side-effect-free preload path only.
            cfg.preloadStream({ path: cfg.nextStreamUrl, streamType: resolvedStreamType, audioStreamIndex: 0, preferredAudioLang: cfg.preferredAudioLang || "" })
            const nextMediaId = cfg.nextMediaId ?? cfg.mediaId
            const nextMalId = cfg.nextMalId !== undefined ? cfg.nextMalId : cfg.malId
            const nextEp = cfg.nextEpisodeNumber ?? (cfg.episodeNumber != null ? cfg.episodeNumber + 1 : undefined)

            // Y la placa del título del siguiente (su resumen), si es un episodio de Drive.
            if (!isMovieFormat(cfg.nextMediaFormat ?? cfg.mediaFormat)) {
                const nextStoreKey = nextMalId || nextMediaId
                const cachedNext = nextStoreKey
                    ? useSkipTimesStore.getState().seriesSkipTimes[String(nextStoreKey)]
                    : undefined
                const cachedNextOpEnd =
                    cachedNext &&
                    typeof cachedNext.opStart === "number" &&
                    typeof cachedNext.opEnd === "number" &&
                    isValidOpeningWindow({ startTime: cachedNext.opStart, endTime: cachedNext.opEnd, source: "propagated" })
                        ? cachedNext.opEnd
                        : undefined
                const sameSeries = nextMediaId === cfg.mediaId && nextMalId === cfg.malId
                const currentOpEnd =
                    sameSeries && cfg.skipTimesOp && isValidOpeningWindow(cfg.skipTimesOp)
                        ? cfg.skipTimesOp.endTime
                        : undefined
                const opEndHint = cachedNextOpEnd ?? currentOpEnd
                const prefetchFrom =
                    typeof opEndHint === "number" && Number.isFinite(opEndHint) && opEndHint >= OP_MIN_DURATION_S
                        ? Math.max(0, Math.floor(opEndHint) - 5)
                        : undefined
                if (prefetchFrom !== undefined) {
                    prefetchDriveTitleCard(cfg.nextStreamUrl, prefetchFrom)
                } else {
                    prefetchDriveTitleCard(cfg.nextStreamUrl)
                }
            }
            if ((nextMalId || nextMediaId) && nextEp) {
                cfg.queryClient?.prefetchQuery({
                    queryKey: aniskipQueryKeys.times(nextMalId, nextMediaId, nextEp),
                    queryFn: () => getAniSkipTimes({ malId: nextMalId ?? null, mediaId: nextMediaId ?? null, episodeNumber: nextEp, episodeDuration: 0 })
                })
            }
        }

        const edLeadSeconds = cfg.marathonAdvanceMode ? 60 : 45
        const endLeadSeconds = cfg.marathonAdvanceMode ? 75 : 60
        const nearPrestage =
            total > 0 &&
            cfg.hasNextEpisode &&
            cfg.canAdvanceMedia &&
            (cfg.marathonAdvanceMode || cfg.autoSkipOutroPref || cfg.autoPlayNextEpisode) &&
            ((activeEd != null && activeEd.startTime - curr <= edLeadSeconds) ||
                total - curr <= endLeadSeconds ||
                (activeEd != null && curr >= activeEd.startTime))
        if (nearPrestage && !shouldPrestageNextRef.current) {
            setShouldPrestageNext(true)
        } else if (!nearPrestage && shouldPrestageNextRef.current && total > 0 && total - curr > 180 && (!activeEd || activeEd.startTime - curr > 120)) {
            setShouldPrestageNext(false)
        }

        // ── 8. "Up next" panel + countdown visibility ─────────────────────────
        const inEdWindow = activeEd ? curr >= activeEd.startTime && curr < activeEd.endTime : false
        const shouldShowNext = shouldShowNextEpisode({
            mediaFormat: cfg.mediaFormat,
            isQueuePlayback: cfg.isQueuePlayback,
            marathonMode: cfg.marathonAdvanceMode,
            hasNextEpisode: cfg.hasNextEpisode,
            total,
            curr,
            inEdWindow,
        })

        if (shouldShowNext) {
            if (!showNextEpisodeRef.current) {
                setShowNextEpisode(true)
                const wantCountdown = !cfg.marathonAdvanceMode && cfg.autoPlayNextEpisode
                setShowCountdown(wantCountdown)
                setCountdownSeconds(COUNTDOWN_START)
            }
        } else {
            if (showNextEpisodeRef.current) {
                setShowNextEpisode(false)
                setShowCountdown(false)
            }
        }

        // ── 9. Marathon mode auto-advance ────────────────────────────────
        if (!cfg.isInitialProgressPending && !cancelledAutoAdvanceRef.current && shouldAutoAdvanceMarathon({
            marathonMode: cfg.marathonAdvanceMode,
            hasNextEpisode: cfg.hasNextEpisode,
            hasOnNext: cfg.onNextEpisode != null,
            mediaFormat: cfg.mediaFormat,
            isQueuePlayback: cfg.isQueuePlayback,
            ended: video.ended,
            total,
            curr,
        })) {
            tryAdvance({
                ended: video.ended,
                isAutomatic: true,
                completed: true,
                onCancel: () => { cancelledAutoAdvanceRef.current = true },
            })
        }
    }, [setActiveChapter, setSegmentProgress, setShowNextEpisode, setSkipMode, setSkipIncludesMergedOpRecap, setSkipRemainingSeconds, setShouldPrestageNext, activeChapterRef, showNextEpisodeRef, skipModeRef, skipIncludesMergedOpRecapRef, skipRemainingSecondsRef, segmentProgressRef, shouldPrestageNextRef, triggerToast, videoRef, tryAdvance, skipOutroInPlace, markCoveredChapters])

    // D6: Se eliminó el efecto que limpiaba hasTriggeredNextEpisodeRef cuando
    // showNextEpisode pasaba a false. Ese comportamiento era incorrecto: si el
    // usuario retrocede dentro del outro y el panel se oculta y reaparece, el
    // guard quedaba limpio y el avance podía re-dispararse. El ref ahora se
    // limpia exclusivamente en el reset por cambio de episodio (~línea 275),
    // keyed en `${episodeNumber}_${playableUrl}`.

    // ── Reset skip flags when marathon mode is activated ────────────────────────
    // If the user enables marathon mode while the video is inside an intro/outro
    // window (or after already passing through it without auto-skipping), the
    // forced handleTimeUpdate() in player-core won't fire the skip because
    // hasAutoSkippedIntroRef is true from a previous manual skip or heuristic pass.
    // Resetting the flags here gives processTimeUpdates a clean slate so the
    // very next timeupdate (or the force-check) can skip immediately.
    useEffect(() => {
        if (marathonMode) {
            if (marathonHandledByToggleRef.current) {
                marathonHandledByToggleRef.current = false
                return
            }
            hasAutoSkippedIntroRef.current = false
            hasAutoSkippedOutroRef.current = false
            hasAutoSkippedRecapRef.current = false
        } else {
            marathonHandledByToggleRef.current = false
        }
    }, [marathonMode])


    // ── Countdown tick ────────────────────────────────────────────────────────────
    const remainingProgress = useMemo(() => (countdownSeconds / COUNTDOWN_START) * 100, [countdownSeconds])

    useEffect(() => {
        if (showNextEpisode && countdownSeconds > 0 && showCountdown) {
            nextEpisodeTimerRef.current = setTimeout(() => setCountdownSeconds(c => c - 1), 1000)
        } else if (showNextEpisode && countdownSeconds === 0 && showCountdown) {
            tryAdvance({ isAutomatic: true, completed: true })
        }
        return () => { if (nextEpisodeTimerRef.current) clearTimeout(nextEpisodeTimerRef.current) }
    }, [showNextEpisode, countdownSeconds, showCountdown, tryAdvance])

    // ── Auto-advance on video end ─────────────────────────────────────────────────
    // onNextEpisode is intentionally NOT in the dep array: it is an inline arrow
    // function in the parent and gets a new reference on every parent re-render.
    // Including it would cause React to cancel the pending 1-second timer on each
    // re-render (via the effect cleanup), meaning onNextEpisode() would never fire.
    // We read it through configRef.current inside the callback so it is always current.
    // episodeNumber IS in the dep array on purpose: if the episode advances through any
    // other path (manual click, "Up next" panel, shortcut) while this timer is pending,
    // the cleanup cancels it — otherwise the stale timer fired against the already-updated
    // queue index and skipped an extra episode.
    useEffect(() => {
        if (videoEnded && hasNextEpisode && configRef.current.onNextEpisode && canAdvanceMedia && (marathonAdvanceMode || autoPlayNextEpisode)) {
            if (marathonAdvanceMode) {
                tryAdvance({ ended: true, isAutomatic: true, completed: true })
            } else {
                if (!hasTriggeredNextEpisodeRef.current) {
                    const timer = setTimeout(() => {
                        tryAdvance({ ended: true, isAutomatic: true, completed: true })
                    }, 1000)
                    return () => clearTimeout(timer)
                }
            }
        }
    }, [videoEnded, hasNextEpisode, autoPlayNextEpisode, marathonAdvanceMode, canAdvanceMedia, episodeNumber, tryAdvance])

    /** Salta intro o resumen que arranca al inicio del episodio (<= INTRO_START_SNAP_S salvo cold open) mientras la cortina negra sigue opaca. */
    const tryEagerStartSkip = useCallback((): boolean => {
        const video = videoRef.current
        if (!video) return false
        if (typeof video.readyState === "number" && video.readyState < 1) return false
        const cfg = configRef.current
        if (!cfg.marathonMode && !cfg.autoSkipIntroPref) return false
        if (cfg.isInitialProgressPending || cfg.initialProgressSeconds > INTRO_START_SNAP_S) return false

        const curr = video.currentTime
        if (!Number.isFinite(curr)) return false

        const total = getEffectiveTotal(video)
        const effectiveTotal = total > 0 && Number.isFinite(total) ? total : Infinity
        const recap = cfg.skipTimesRecap
        const unified = resolveUnifiedOpeningWindow({
            skipTimesOp: cfg.skipTimesOp,
            skipTimesRecap: recap,
            chapters: cfg.chapters,
            total: effectiveTotal,
            mediaFormat: cfg.mediaFormat,
        })

        const canSkipNormalStart =
            !hasAutoSkippedIntroRef.current &&
            !hasAutoSkippedRecapRef.current &&
            curr <= INTRO_START_SNAP_S &&
            Boolean(unified && unified.startTime === 0 && curr < unified.endTime && unified.canAutoSkip)

        const canSkipLateMergedRecap = Boolean(
            unified &&
            unified.canAutoSkip &&
            unified.includesMergedOpRecap &&
            !(hasAutoSkippedIntroRef.current && hasAutoSkippedRecapRef.current) &&
            curr >= unified.startTime &&
            curr < unified.endTime - 0.5
        )

        if (unified && (canSkipNormalStart || canSkipLateMergedRecap)) {
            if (unified.includesOp) hasAutoSkippedIntroRef.current = true
            if (unified.includesRecap) hasAutoSkippedRecapRef.current = true
            markCoveredChapters(cfg.chapters, unified.startTime, unified.endTime)
            preSkipPositionRef.current = curr
            autoStartedFromOffsetRef.current = true
            setVideoCurrentTime(video, unified.endTime)
            lastAutoSkipSeekTimestampRef.current = Date.now()
            video.play().catch(() => {})
            setSkipMode(null)
            setSkipIncludesMergedOpRecap(false)
            triggerToast(unified.includesMergedOpRecap ? "intro-recap" : unified.includesRecap ? "recap" : "intro")
            return true
        }

        if (curr > INTRO_START_SNAP_S || hasAutoSkippedIntroRef.current || hasAutoSkippedRecapRef.current) {
            return false
        }

        const standalone = unified?.standaloneRecap
        if (standalone && standalone.startTime === 0 && curr < standalone.endTime && shouldAutoSkip(standalone.source)) {
            hasAutoSkippedRecapRef.current = true
            markCoveredChapters(cfg.chapters, standalone.startTime, standalone.endTime)
            preSkipPositionRef.current = curr
            autoStartedFromOffsetRef.current = true
            setVideoCurrentTime(video, standalone.endTime)
            lastAutoSkipSeekTimestampRef.current = Date.now()
            video.play().catch(() => {})
            setSkipMode(null)
            setSkipIncludesMergedOpRecap(false)
            triggerToast("recap")
            return true
        }

        if (cfg.chapters.length > 0) {
            const introChap = findSkippableChapter(
                cfg.chapters.filter((c) => isIntroChapter(c) && resolveUnifiedOpeningWindow({
                    skipTimesOp: { startTime: c.startTime, endTime: c.endTime, source: "chapters" },
                    chapters: cfg.chapters,
                    total: effectiveTotal,
                    mediaFormat: cfg.mediaFormat,
                    allowHeuristicFallback: false,
                })?.startTime === 0),
                curr,
                skippedChaptersRef.current,
                {
                    autoSkipIntroPref: cfg.autoSkipIntroPref || cfg.marathonMode,
                    autoSkipOutroPref: false,
                    skipIntermediates: false,
                }
            )
            if (introChap) {
                const chapUnified = resolveUnifiedOpeningWindow({
                    skipTimesOp: { startTime: introChap.startTime, endTime: introChap.endTime, source: "chapters" },
                    skipTimesRecap: recap,
                    chapters: cfg.chapters,
                    total: effectiveTotal,
                    mediaFormat: cfg.mediaFormat,
                    allowHeuristicFallback: false,
                })
                const target = chapUnified ? chapUnified.endTime : introChap.endTime
                skippedChaptersRef.current.add(getChapterSkipKey(introChap))
                hasAutoSkippedIntroRef.current = true
                if (chapUnified?.includesRecap) {
                    hasAutoSkippedRecapRef.current = true
                }
                if (chapUnified) {
                    markCoveredChapters(cfg.chapters, chapUnified.startTime, chapUnified.endTime)
                }
                preSkipPositionRef.current = curr
                autoStartedFromOffsetRef.current = true
                setVideoCurrentTime(video, target)
                lastAutoSkipSeekTimestampRef.current = Date.now()
                video.play().catch(() => {})
                setSkipMode(null)
                setSkipIncludesMergedOpRecap(false)
                triggerToast(chapUnified?.includesMergedOpRecap ? "intro-recap" : "intro")
                return true
            }
        }

        return false
    }, [videoRef, getEffectiveTotal, setSkipMode, setSkipIncludesMergedOpRecap, triggerToast, markCoveredChapters])

    const advanceToNextEpisode = useCallback(() => {
        const video = videoRef.current
        const total = video ? getEffectiveTotal(video) : 0
        const curr = video?.currentTime ?? 0
        const activeEd = resolveActiveEd(configRef.current.skipTimesEd, total, configRef.current.mediaFormat)
        const inEd = Boolean(activeEd && curr >= activeEd.startTime && curr <= activeEd.endTime)
        const nearEnd = total > 0 && total - curr <= 3
        const completed = Boolean(video?.ended || inEd || nearEnd)
        tryAdvance({ isAutomatic: false, ended: video?.ended, completed })
    }, [tryAdvance, videoRef, getEffectiveTotal])

    const autoStartOffset = useMemo(
        () =>
            computeAutoStartOffset({
                enabled: marathonMode || autoSkipIntroPref,
                skipTimesOp,
                skipTimesRecap,
                chapters,
                duration,
                mediaFormat,
            }),
        [marathonMode, autoSkipIntroPref, skipTimesOp, skipTimesRecap, chapters, duration, mediaFormat]
    )

    // ── Cleanup ───────────────────────────────────────────────────────────────────
    useEffect(() => {
        return () => {
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
            if (nextEpisodeTimerRef.current) clearTimeout(nextEpisodeTimerRef.current)
        }
    }, [])

    return {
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
        showCountdown,
        processTimeUpdates,
        checkManualSkipOverrides,
        undoSkip,
        advanceToNextEpisode,
        tryEagerStartSkip,
        shouldPrestageNext,
        autoStartOffset,
        skipTimesRecap,
        skipTimesPreview,
    }
}
