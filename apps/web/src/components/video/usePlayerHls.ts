'use no memo'
import { useEffect, useLayoutEffect, useRef } from "react"
import type Hls from "hls.js"
import { AudioTrack, SubtitleTrack } from "@/components/ui/track-types"
import { hasStartupGap } from "./hls-buffer"
import { probeDriveQuotaError } from "./drive-quota"

/**
 * Inicia la reproducción y clasifica el fallo de la promesa de `play()`.
 *
 * Un `AbortError` NO es un bloqueo de autoplay: ocurre cuando el efecto se
 * re-ejecuta (p. ej. cambio de stream direct→hls) y el cleanup destruye el hls
 * o llama `video.load()` mientras la promesa de `play()` anterior sigue pendiente.
 * Es una carrera de teardown esperada y benigna, así que la ignoramos en silencio.
 * Solo un bloqueo real de política del navegador (`NotAllowedError`) merece un warn.
 */
function attemptAutoplay(video: HTMLVideoElement, setIsPlaying: (playing: boolean) => void): void {
    video.play()
        .then(() => setIsPlaying(true))
        .catch((err: unknown) => {
            setIsPlaying(false)
            if (err instanceof DOMException && err.name === "AbortError") {
                // Interrumpido por pause()/load() durante el teardown del efecto — benigno.
                return
            }
            console.warn("Autoplay blocked:", err)
        })
}

interface UsePlayerHlsProps {
    videoRef: React.RefObject<HTMLVideoElement | null>
    hlsRef: React.MutableRefObject<Hls | null>
    playableUrl: string
    backendTracks: { audioTracks: AudioTrack[]; subtitleTracks: SubtitleTrack[] } | null
    initialProgressSeconds?: number
    initialProgressSource?: "none" | "autoStart" | "resume"
    isInitialProgressPending?: boolean
    streamSwitchResumeRef?: React.MutableRefObject<number | null>
    setStatus: (status: "loading" | "ready" | "error") => void
    setIsBuffering: (buffering: boolean) => void
    setErrorMsg: (msg: string) => void
    setHlsLevels: (levels: { index: number; label: string; height: number }[]) => void
    /** Se llama con el nivel más alto cuando se fija como calidad por defecto (ver MANIFEST_PARSED). */
    onMaxLevelLocked?: (index: number) => void
    setAudioTracks: (tracks: AudioTrack[]) => void
    setSubtitleTracks: (tracks: SubtitleTrack[]) => void
    setActiveAudioIndex: (index: number) => void
    setIsPlaying: (playing: boolean) => void
    /** Llamado UNA sola vez cuando el reproductor nativo (direct play) encuentra un
     *  error irrecuperable. Retorna true si hizo fallback a transcode, false si no
     *  puede (transcode desactivado) para que el caller muestre error inmediato. */
    onDirectPlayFailed?: () => boolean | void
    setIsStreamSwitching?: (switching: boolean) => void
    retryNonce?: number
    replayNonce?: number
    /** Error ya conocido del servidor al pedir el stream: se muestra sin esperar el timeout. */
    streamRequestError?: string | null
}

function setRefValue<T>(ref: React.MutableRefObject<T>, value: T) {
    ref.current = value
}

function setVideoSrc(video: HTMLVideoElement, src: string) {
    video.src = src
}

export function usePlayerHls({
    videoRef,
    hlsRef,
    playableUrl,
    backendTracks,
    initialProgressSeconds,
    initialProgressSource = "none",
    isInitialProgressPending = false,
    streamSwitchResumeRef,
    setStatus,
    setIsBuffering,
    setErrorMsg,
    setHlsLevels,
    onMaxLevelLocked,
    setAudioTracks,
    setSubtitleTracks,
    setActiveAudioIndex,
    setIsPlaying,
    onDirectPlayFailed,
    setIsStreamSwitching,
    retryNonce = 0,
    replayNonce = 0,
    streamRequestError = null,
}: UsePlayerHlsProps) {
    const backendTracksRef = useRef(backendTracks)
    const initialProgressRef = useRef(initialProgressSeconds)
    const initialProgressSourceRef = useRef<"none" | "autoStart" | "resume">(initialProgressSource)
    const appliedInitialSourceRef = useRef<"none" | "autoStart" | "resume">("none")
    const appliedInitialTargetRef = useRef<number>(0)
    const manifestParsedRef = useRef<boolean>(false)
    const wasPendingForStreamRef = useRef<boolean>(isInitialProgressPending)
    // Guard: solo disparar onDirectPlayFailed una sola vez por playableUrl.
    const directPlayFailedFiredRef = useRef(false)
    const onDirectPlayFailedRef = useRef(onDirectPlayFailed)
    // eslint-disable-next-line react-hooks/refs -- intentional: update ref to latest callback for useEffect
    onDirectPlayFailedRef.current = onDirectPlayFailed

    useEffect(() => {
        backendTracksRef.current = backendTracks
    }, [backendTracks])

    useLayoutEffect(() => {
        initialProgressRef.current = initialProgressSeconds
        initialProgressSourceRef.current = initialProgressSource
    }, [initialProgressSeconds, initialProgressSource])

    useEffect(() => {
        // Resetear el guard de fallback cuando cambia el video o se reinicia el episodio.
        directPlayFailedFiredRef.current = false
    }, [playableUrl, replayNonce])

    // Decoupled track updates.
    // - Audio: only for non-HLS streams (HLS gets tracks from AUDIO_TRACKS_UPDATED event).
    // - Subtitles: ALWAYS use backend tracks regardless of stream type.
    //   Subs are served via /api/v1/mediastream/subtitles + JASSUB, not via the HLS manifest
    //   (the master playlist intentionally emits CLOSED-CAPTIONS=NONE and no EXT-X-MEDIA:TYPE=SUBTITLES).
    //   If we waited for SUBTITLE_TRACKS_UPDATED it would never fire, leaving subtitleTracks empty.
    useEffect(() => {
        if (!backendTracks) return
        const isHlsUrl = playableUrl.includes(".m3u8")

        if (!isHlsUrl) {
            // Direct-play: seed both audio and subtitles from backend
            setAudioTracks(backendTracks.audioTracks)
        }
        // Always seed subtitles from backend (HLS manifest never carries subtitle tracks)
        setSubtitleTracks(backendTracks.subtitleTracks)
    }, [backendTracks, playableUrl, setAudioTracks, setSubtitleTracks])

    useEffect(() => {
        if (!playableUrl && streamRequestError) {
            Promise.resolve().then(() => {
                setStatus("error")
                setErrorMsg(streamRequestError)
                setIsBuffering(false)
            })
            return
        }

        if (!playableUrl) {
            Promise.resolve().then(() => {
                setStatus("loading")
                setIsBuffering(true)
            })
            const timer = setTimeout(() => {
                setStatus("error")
                setErrorMsg("El servidor tardó más de 30 s en responder. Revisa tu conexión e inténtalo de nuevo.")
                setIsBuffering(false)
            }, 30000)
            return () => clearTimeout(timer)
        }

        const video = videoRef.current
        if (!video) return

        const switchResume = streamSwitchResumeRef?.current ?? null
        const getInitialProgress = () =>
            (switchResume != null && switchResume > 0)
                ? switchResume
                : (initialProgressRef.current || 0)

        if (streamSwitchResumeRef) streamSwitchResumeRef.current = null
        appliedInitialSourceRef.current = "none"
        appliedInitialTargetRef.current = 0
        manifestParsedRef.current = false
        wasPendingForStreamRef.current = false

        Promise.resolve().then(() => {
            setStatus("loading")
            setIsBuffering(true)
        })

        if (hlsRef.current) {
            hlsRef.current.destroy()
            setRefValue(hlsRef, null)
        }

        const isHlsUrl = playableUrl.includes(".m3u8")
        let hlsInstance: Hls | null = null
        // Track media error recovery attempts to implement the two-pass strategy:
        // 1st failure → recoverMediaError(), 2nd failure → swapAudioCodec() + recoverMediaError(), 3rd → fatal
        let mediaRecoveryAttempt = 0
        let networkRecoveryAttempt = 0
        let initialSeekDone = false
        // `canplay` se vuelve a disparar tras cada seek a una zona sin buffer: el
        // autoplay va solo en la primera carga para no reanudar un video pausado.
        let initialAutoplayDone = false
        let stalledCountRef = 0
        let stallRecoveries = 0
        let destroyed = false
        const destroyOnce = () => {
            if (destroyed) return
            destroyed = true
            try {
                hlsInstance?.destroy()
            } catch {}
            hlsInstance = null
            if (hlsRef.current) setRefValue(hlsRef, null)
        }

        const handleLoadedMetadata = () => {
            const progressSeconds = getInitialProgress()
            if (!initialSeekDone && Number.isFinite(progressSeconds) && progressSeconds > 0) {
                video.currentTime = progressSeconds
                initialSeekDone = true
                appliedInitialSourceRef.current = switchResume != null && switchResume > 0 ? "resume" : initialProgressSourceRef.current
                appliedInitialTargetRef.current = progressSeconds
            }
        }

        const handleCanPlay = () => {
            const progressSeconds = getInitialProgress()
            if (!initialSeekDone && Number.isFinite(progressSeconds) && progressSeconds > 0) {
                video.currentTime = progressSeconds
                initialSeekDone = true
                appliedInitialSourceRef.current = switchResume != null && switchResume > 0 ? "resume" : initialProgressSourceRef.current
                appliedInitialTargetRef.current = progressSeconds
            }
            setStatus("ready")
            setIsBuffering(false)
            if (!initialAutoplayDone) {
                initialAutoplayDone = true
                attemptAutoplay(video, setIsPlaying)
            }
        }

        const handleNativeError = () => {
            // Drive con la cuota diaria agotada: el transcode leería la misma
            // fuente y fallaría igual, así que se muestra la causa real.
            const failedSrc = video.currentSrc || video.src
            if (!isHlsUrl && failedSrc.includes("/api/v1/drive/play")) {
                void probeDriveQuotaError(failedSrc).then((quotaMsg) => {
                    if ((video.currentSrc || video.src) !== failedSrc) return
                    if (quotaMsg) {
                        try {
                            setIsStreamSwitching?.(false)
                        } catch {}
                        setStatus("error")
                        setErrorMsg(quotaMsg)
                        return
                    }
                    handleNativeFailure()
                })
                return
            }
            handleNativeFailure()
        }

        const handleNativeFailure = () => {
            // Preservar posición para el fallback direct→transcode: sin esto el
            // nuevo stream arranca en 0/history y se pierden minutos.
            const saveResume = () => {
                try {
                    const t = video.currentTime
                    if (Number.isFinite(t) && t > 0 && streamSwitchResumeRef) {
                        streamSwitchResumeRef.current = t
                    }
                } catch {}
            }
            // En HLS (ya en transcode) un MEDIA_ERR_DECODE no debe disparar el
            // fallback "direct→transcode": sería un no-op que retrasa la UI real.
            if (!isHlsUrl && onDirectPlayFailedRef.current && !directPlayFailedFiredRef.current) {
                directPlayFailedFiredRef.current = true
                saveResume()
                try {
                    setIsStreamSwitching?.(true)
                } catch {}
                console.warn("[player] Direct play native error — triggering onDirectPlayFailed fallback")
                const didFallback = onDirectPlayFailedRef.current()
                // Si el orchestrator hizo fallback (true/undefined legacy), mantener
                // loading y esperar el nuevo playableUrl. Si retornó false
                // (transcode desactivado), mostrar error inmediato en vez de spinner.
                if (didFallback === false) {
                    try {
                        setIsStreamSwitching?.(false)
                    } catch {}
                    setStatus("error")
                    setErrorMsg(video.error?.message || "No se pudo cargar el archivo de video.")
                }
                return
            }
            try {
                setIsStreamSwitching?.(false)
            } catch {}
            setStatus("error")
            setErrorMsg(video.error?.message || "No se pudo cargar el archivo de video.")
        }

        const resolvedUrl = (() => {
            if (!playableUrl) return ""
            if (typeof window !== "undefined") {
                if (playableUrl.startsWith("/")) {
                    return `${window.location.origin}${playableUrl}`
                }
                try {
                    const url = new URL(playableUrl)
                    if (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]") {
                        url.protocol = window.location.protocol
                        url.host = window.location.host
                        return url.toString()
                    }
                } catch {}
            }
            return playableUrl
        })()

        let listenersAdded = false
        let cancelled = false

        const initNativePlayback = () => {
            setVideoSrc(video, resolvedUrl)
            video.load()

            video.addEventListener("loadedmetadata", handleLoadedMetadata)
            video.addEventListener("canplay", handleCanPlay)
            video.addEventListener("error", handleNativeError)
            listenersAdded = true

            if (backendTracksRef.current) {
                const tracks = backendTracksRef.current
                Promise.resolve().then(() => {
                    setAudioTracks(tracks.audioTracks)
                    setSubtitleTracks(tracks.subtitleTracks)
                })
            }
        }

        if (isHlsUrl) {
            void import("hls.js")
                .then(({ default: Hls }) => {
                    if (cancelled || destroyed) return

                    if (!Hls.isSupported()) {
                        initNativePlayback()
                        return
                    }

                    // Capturar errores nativos del <video> también en HLS (ej. MEDIA_ERR_DECODE
                    // en un fragmento que hls.js no clasifica como fatal). Sin esto la UI
                    // quedaba en spinner infinito.
                    video.addEventListener("error", handleNativeError)
                    // "ready" recién con el primer cuadro decodificable, no al parsear el
                    // manifiesto: con un transcode pesado el primer segmento tarda, y marcar
                    // ready antes quitaba el overlay y dejaba el video en negro sin spinner.
                    // hls.js ya arranca en startPosition y autoplay va en MANIFEST_PARSED.
                    initialSeekDone = true
                    initialAutoplayDone = true
                    video.addEventListener("canplay", handleCanPlay)
                    listenersAdded = true
                    const initialStartPosition = (() => {
                        const p = getInitialProgress()
                        return Number.isFinite(p) && p > 0 ? p : -1
                    })()
                    if (initialStartPosition > 0) {
                        appliedInitialSourceRef.current = switchResume != null && switchResume > 0 ? "resume" : initialProgressSourceRef.current
                        appliedInitialTargetRef.current = initialStartPosition
                    }
                    const hls = new Hls({
                        enableWorker: true,

                        // VOD buffer strategy (Netflix/Plex style).
                        // lowLatencyMode is intentionally omitted — it is designed for live
                        // streams (Twitch-style LL-HLS) and causes hundreds of micro-requests
                        // on VOD content, saturating the network and hurting start times on
                        // heavy files (e.g. 4K MKVs).

                        // Auto quality selection after bandwidth estimation.
                        // startLevel: -1 lets ABR pick the optimal level once bandwidth is measured,
                        // avoiding forced lowest-quality first segment on LAN where transcode is fast.
                        startLevel: -1,

                        // Load the very first fragment as soon as the manifest is parsed,
                        // before attaching to the video element. This shaves one RTT off the
                        // startup sequence.
                        startFragPrefetch: true,

                        // Tell hls.js to start streaming from this position instead of zero.
                        // This prevents throwing away the first chunk when resuming playback
                        // or switching audio tracks (which resumes from streamSwitchResumeRef).
                        startPosition: initialStartPosition,

                        // 15s initial buffer target: transcode cold-start can take 10-15s to produce
                        // the first segment. hls.js fires canplay once this threshold is met.
                        maxBufferLength: 15,
                        // Cap at 2min for 4K HDR memory safety (was 180s / 3min).
                        maxMaxBufferLength: 120,
                        // 40MB hard RAM cap: safer for memory-constrained devices (was 60MB).
                        maxBufferSize: 40 * 1024 * 1024,
                        // Tolerate timestamp gaps up to 1.0s without stalling — common in
                        // anime MKVs with variable keyframe spacing.
                        maxBufferHole: 1.0,
                        nudgeMaxRetry: 8,
                        highBufferWatchdogPeriod: 1,
                        // Don't request 4K segments when the video element is displayed
                        // at a lower resolution (e.g. picture-in-picture or small window).
                        capLevelToPlayerSize: true,
                        // Faster ABR upscale on LAN (was ~3s default ewmaFastLive).
                        abrEwmaFastLive: 1.5,
                        // Faster ABR downscale reaction (was ~9s default ewmaSlowLive).
                        abrEwmaSlowLive: 4.5,
                        abrBandWidthFactor: 0.95,
                        abrBandWidthUpFactor: 0.7,
                        // Back-buffer: keep 30s behind the playhead for smooth backwards seeks without holding excessive RAM.
                        backBufferLength: 30,
                        // The master waits for the keyframe index: on a cold cache with a
                        // remote (Drive) source that took well over 10s and killed playback.
                        manifestLoadingTimeOut: 60000,
                        // On-the-fly transcode has a real cold start: the first .ts of a quality
                        // is only produced after ffmpeg spawns and encodes it (seconds), and a
                        // hover-preload can be competing for the transcoder's governor slots. The
                        // hls.js defaults (~10s) fire a fatal levelLoadTimeOut/fragLoadTimeOut
                        // before that first segment lands, so we widen the level/fragment budgets.
                        levelLoadingTimeOut: 30000,
                        fragLoadingTimeOut: 60000,
                    })
                    setRefValue(hlsRef, hls)
                    hlsInstance = hls

                    hls.loadSource(resolvedUrl)
                    hls.attachMedia(video)

                    hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
                        manifestParsedRef.current = true

                        const levels = data.levels.map((level, index) => ({
                            index,
                            label: level.name || `${level.height}p`,
                            height: level.height
                        }))
                        setHlsLevels(levels)

                        // Calidad máxima por defecto: se fija el nivel más alto en vez de dejar que el ABR
                        // baje a tiers re-codificados cuando un segmento tarda. Cada bajada obliga al servidor
                        // a levantar encoders nuevos y el stream igual se corta; el arranque puede demorar un
                        // poco, pero se mantiene la calidad. "Automática" en el menú devuelve el ABR.
                        if (levels.length > 1) {
                            const top = levels.reduce((best, l) => (l.height > best.height ? l : best))
                            hls.currentLevel = top.index
                            onMaxLevelLocked?.(top.index)
                        }

                        // Si la posición inicial (continuidad o autoStartOffset) llegó mientras se descargaba
                        // el manifiesto HLS, arrancar en ese punto antes del primer segmento.
                        const lateStart = getInitialProgress()
                        if (initialStartPosition <= 0 && Number.isFinite(lateStart) && lateStart > 0 && appliedInitialSourceRef.current === "none") {
                            appliedInitialSourceRef.current = switchResume != null && switchResume > 0 ? "resume" : initialProgressSourceRef.current
                            appliedInitialTargetRef.current = lateStart
                            hls.startLoad(lateStart)
                        }

                        // Autoplay when HLS manifest is parsed and stream is ready
                        attemptAutoplay(video, setIsPlaying)
                    })

                    hls.on(Hls.Events.FRAG_LOADED, () => {
                        networkRecoveryAttempt = 0 // Reiniciar contador si hay conexión estable
                        stalledCountRef = 0
                    })

                    hls.on(Hls.Events.FRAG_BUFFERED, () => {
                        if (hasStartupGap(video)) {
                            video.currentTime = video.buffered.start(0) + 0.01
                        }
                    })

                    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_, data) => {
                        // Enrich hls.js tracks with backend metadata (absolute index, codec, channels, default).
                        // hls.js assigns sequential ids (0,1,2…) but the backend audio URI uses the
                        // ABSOLUTE stream index from the container (./audio/{index}/index.m3u8).
                        // Without this merge, selecting track N would request the wrong audio stream.
                        const backendAudioTracks = backendTracksRef.current?.audioTracks || []
                        const mappedTracks = data.audioTracks.map((t, idx) => {
                            const backend = backendAudioTracks[idx]
                            return {
                                // Preserve the backend's absolute container index.
                                // Falls back to the hls.js sequential id only when backend data is missing.
                                index: backend?.index ?? idx,
                                // hlsId is the hls.js internal sequential id used for hls.audioTrack assignment.
                                hlsId: idx,
                                language: t.lang || backend?.language || "und",
                                title: t.name || backend?.title || t.lang || `Audio ${t.id}`,
                                codec: backend?.codec,
                                channels: backend?.channels,
                                default: backend?.default ?? (t.default === true),
                            }
                        })
                        setAudioTracks(mappedTracks.length > 0 ? mappedTracks : backendAudioTracks)
                        // hls.audioTrack es la posición en la lista de hls.js; el resto del
                        // player compara contra track.index (índice del contenedor).
                        setActiveAudioIndex(mappedTracks[hls.audioTrack]?.index ?? hls.audioTrack)
                    })

                    // Subtitle tracks: the HLS master playlist does NOT include EXT-X-MEDIA:TYPE=SUBTITLES
                    // (it emits CLOSED-CAPTIONS=NONE instead). Subtitles are served via the backend's
                    // /subtitles endpoint and rendered by JASSUB. Therefore:
                    // - SUBTITLE_TRACKS_UPDATED fires with an empty array → we must NOT overwrite the
                    //   backend-seeded subtitleTracks. If hls.js somehow emits real subtitle entries
                    //   (future-proofing), we ignore them and keep relying on the backend URL+codec data.
                    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
                        // Intentionally do NOT call setSubtitleTracks here.
                        // Subtitles were already seeded from backendTracks in the effect above.
                    })

                    hls.on(Hls.Events.ERROR, (_, data) => {
                        if (data.fatal) {
                            console.error("Fatal HLS error:", data)
                            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                                // Sin manifiesto no hay nada que reanudar: hls.js ya reintentó la carga y
                                // startLoad() no vuelve a emitir error, así que el contador de abajo nunca
                                // llegaba a 5 y el overlay quedaba cargando para siempre.
                                if (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR || data.details === Hls.ErrorDetails.MANIFEST_LOAD_TIMEOUT) {
                                    const code = data.response?.code
                                    console.error("HLS: no se pudo cargar el manifiesto", data.details, code)
                                    setStatus("error")
                                    setErrorMsg(`El servidor no pudo preparar el video${code ? ` (error ${code})` : ""}. Revisa que el archivo esté disponible e inténtalo de nuevo.`)
                                    setIsBuffering(false)
                                    destroyOnce()
                                    return
                                }
                                networkRecoveryAttempt++
                                if (networkRecoveryAttempt <= 5) {
                                    console.warn(`HLS: Fatal network error (attempt ${networkRecoveryAttempt}/5), attempting recovery...`)
                                    hls.startLoad()
                                } else {
                                    console.error("HLS: Network error is unrecoverable after 5 attempts")
                                    setStatus("error")
                                    setErrorMsg("Se perdió la conexión con el servidor y no se pudo recuperar tras 5 intentos. Revisa tu conexión e inténtalo de nuevo.")
                                    destroyOnce()
                                }
                            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                                mediaRecoveryAttempt++
                                if (mediaRecoveryAttempt === 1) {
                                    // 1er intento: recuperación estándar del media element
                                    console.warn("HLS: Fatal media error (attempt 1/2), calling recoverMediaError()...")
                                    hls.recoverMediaError()
                                } else if (mediaRecoveryAttempt === 2) {
                                    // 2do intento: el codec de audio puede ser incompatible, hacer swap y reintentar
                                    console.warn("HLS: Fatal media error (attempt 2/2), swapping audio codec and recovering...")
                                    hls.swapAudioCodec()
                                    hls.recoverMediaError()
                                } else {
                                    // Recuperación fallida — mostrar pantalla de error
                                    console.error("HLS: Media error is unrecoverable after 2 attempts:", data.details)
                                    setStatus("error")
                                    setErrorMsg(video.error?.message || `No se pudo decodificar el video (${data.details}).`)
                                    destroyOnce()
                                }
                            } else {
                                // Error irrecuperable
                                setStatus("error")
                                setErrorMsg(`La reproducción falló y no se pudo recuperar (${data.details}).`)
                                destroyOnce()
                            }
                        } else {
                            // Errores no fatales de buffer: hls.js se recupera solo, pero con transcode forzamos
                            if (data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR) {
                                stalledCountRef++
                                const v = videoRef.current
                                if (v && v.buffered.length === 0) {
                                    // nada bufferizado en el playhead: forzar refetch desde la posición actual
                                    hls.startLoad(Math.max(0, v.currentTime - 0.1))
                                } else if (v && hasStartupGap(v)) {
                                    v.currentTime = v.buffered.start(0) + 0.01
                                } else if (v) {
                                    // hueco pequeño: nudge por encima del hole
                                    v.currentTime = v.currentTime + 0.1
                                }
                                if (stalledCountRef > 12) {
                                    stallRecoveries++
                                    stalledCountRef = 0
                                    if (stallRecoveries > 3) {
                                        console.error("HLS: stalls persistentes tras 3 recoveries — mostrando error")
                                        setStatus("error")
                                        setErrorMsg("La reproducción se detuvo varias veces por falta de datos. Inténtalo de nuevo o cambia la fuente en Más opciones.")
                                        setIsBuffering(false)
                                        destroyOnce()
                                    } else {
                                        hls.recoverMediaError()
                                    }
                                }
                            } else if (data.details === Hls.ErrorDetails.BUFFER_SEEK_OVER_HOLE) {
                                console.warn("HLS: Non-fatal buffer stall, waiting for recovery:", data.details)
                            }
                        }
                    })
                })
                .catch((err) => {
                    if (cancelled || destroyed) return
                    console.error("HLS: no se pudo cargar el módulo hls.js:", err)
                    setStatus("error")
                    setErrorMsg("No se pudo inicializar el reproductor HLS.")
                    setIsBuffering(false)
                })
        } else {
            initNativePlayback()
        }

        const currentHlsRef = hlsRef
        return () => {
            cancelled = true
            if (hlsInstance && !destroyed) {
                destroyed = true
                try {
                    hlsInstance.destroy()
                } catch {}
                if (currentHlsRef.current === hlsInstance) {
                    setRefValue(currentHlsRef, null)
                }
                hlsInstance = null
            }
            video.removeAttribute("src")
            try {
                video.load()
            } catch {}
            if (listenersAdded) {
                video.removeEventListener("loadedmetadata", handleLoadedMetadata)
                video.removeEventListener("canplay", handleCanPlay)
                video.removeEventListener("error", handleNativeError)
            }
        }
    }, [
        playableUrl,
        videoRef,
        hlsRef,
        setStatus,
        setIsBuffering,
        setErrorMsg,
        setHlsLevels,
        onMaxLevelLocked,
        setAudioTracks,
        setSubtitleTracks,
        setActiveAudioIndex,
        setIsPlaying,
        streamSwitchResumeRef,
        retryNonce,
        replayNonce,
        setIsStreamSwitching,
        streamRequestError,
    ])

    useEffect(() => {
        if (isInitialProgressPending) {
            wasPendingForStreamRef.current = true
        }
    }, [isInitialProgressPending, playableUrl, replayNonce])

    // Aplicar initialProgressSeconds tardío (p. ej. continuidad de cola que resuelve tras montar)
    // o anular un autoStartOffset provisional cuando llega la reanudación real de continuidad.
    useEffect(() => {
        if (!playableUrl) return
        if (!Number.isFinite(initialProgressSeconds) || !initialProgressSeconds || initialProgressSeconds <= 0) return
        const video = videoRef.current
        if (!video) return

        const applied = appliedInitialSourceRef.current
        if (applied === "resume") return

        const curr = video.currentTime
        if (applied === "autoStart") {
            const isResumeOverride = initialProgressSource === "resume"
            const isExtendedAutoStart =
                initialProgressSource === "autoStart" &&
                initialProgressSeconds > appliedInitialTargetRef.current + 0.5
            if (!isResumeOverride && !isExtendedAutoStart) return
            // Solo sobreescribir autoStartOffset si el usuario no hizo scrub manual lejos del inicio.
            const nearInitialOrAutoStart = curr <= 2 || Math.abs(curr - appliedInitialTargetRef.current) <= 8
            if (!nearInitialOrAutoStart) return
        } else {
            const maxGrace =
                wasPendingForStreamRef.current && initialProgressSource === "resume"
                    ? 10
                    : initialProgressSource === "autoStart"
                        ? 6
                        : 2
            if (curr > maxGrace) return
        }

        appliedInitialSourceRef.current = initialProgressSource
        appliedInitialTargetRef.current = initialProgressSeconds

        const hls = hlsRef.current
        if (hls && playableUrl.includes(".m3u8")) {
            if (video.readyState >= 1) {
                video.currentTime = initialProgressSeconds
            } else if (manifestParsedRef.current) {
                hls.startLoad(initialProgressSeconds)
            }
            return
        }

        if (video.readyState >= 1) {
            video.currentTime = initialProgressSeconds
        }
    }, [playableUrl, initialProgressSeconds, initialProgressSource, retryNonce, replayNonce, videoRef, hlsRef])
}
