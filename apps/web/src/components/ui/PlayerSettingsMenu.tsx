import * as React from "react"
import { createPortal } from "react-dom"
import { AnimatePresence } from "framer-motion"
import { PresenceSurface } from "@/components/ui/kinetics/presence-surface"
import { useReducedMotion } from "@/hooks/use-reduced-motion"
import { IconMediaVolume2, IconMediaSubtitles, IconNavigationLayers, IconStatusMonitor, IconMediaForward, IconUiCheck, IconUiSettings, IconUiMoreHorizontal, IconUiSpinner } from "@/components/ui/icons";
import { cn } from "@/components/ui/core/styling"

import type { PlayerSettingsMenuProps } from "./track-types"
import { SettingsLayout, MenuButton } from "./player-settings/SettingsLayout"
import { AudioSettings } from "./player-settings/AudioSettings"
import { SubtitleSettings } from "./player-settings/SubtitleSettings"
import { QualitySettings } from "./player-settings/QualitySettings"
import { PlaybackSettings } from "./player-settings/PlaybackSettings"
import { audioTrackName, subtitleTrackName } from "./player-settings/track-labels"
import { PLAYER_ICON_BTN, PLAYER_ICON_BTN_ACTIVE } from "@/components/video/player-theme"
import { IconMediaQueue, IconNavigationList, IconStatusMonitorPlay } from "@/components/ui/icons"

type SettingsView = "main" | "audio" | "subtitles" | "quality" | "playback" | "image"

const ASPECT_RATIO_LABELS: Record<string, string> = {
    contain: "Ajustado",
    cover: "Recortar",
    fill: "Estirar",
    "16/9": "16:9 panorámico",
    "21/9": "21:9 ultrapanorámico",
}

export function PlayerSettingsMenu({
    panelContainer,
    variant = "all",
    title,
    onOpenEpisodes,
    onOpenQueue,
    onOpenInMpv,
    mpvPending = false,
    audioTracks,
    activeAudioIndex,
    onSelectAudio,
    subtitleTracks,
    activeSubtitleIndex,
    onSelectSubtitle,
    sources = [],
    currentSourceUrl,
    currentSourceType,
    onSourceChange,
    isLoadingSubtitle = false,
    className,
    open,
    onOpenChange,
    playbackRate = 1,
    onPlaybackRateChange,
    autoSkipIntro = false,
    onAutoSkipIntroChange,
    autoSkipOutro = false,
    onAutoSkipOutroChange,
    hlsLevels = [],
    activeHlsLevel = -1,
    onHlsLevelChange,
    aspectRatio = "contain",
    onAspectRatioChange,
    subtitleSize = 100,
    onSubtitleSizeChange,
    loopEnabled = false,
    onLoopEnabledChange,
    autoDisableSubtitlesWhenDubbed = true,
    onAutoDisableSubtitlesWhenDubbedChange,
    marathonMode = false,
    onMarathonModeChange,
    controlsHideDelayMs,
    onControlsHideDelayMsChange,
    mediaId,
    mediaFormat,
}: PlayerSettingsMenuProps) {
    const reduceMotion = useReducedMotion()
    const viewVariants = React.useMemo(() => ({
        initial: (direction: number) => ({
            opacity: 0,
            x: reduceMotion ? 0 : direction * 12,
        }),
        animate: {
            opacity: 1,
            x: 0,
        },
        exit: (direction: number) => ({
            opacity: 0,
            x: reduceMotion ? 0 : direction * -12,
        }),
    }), [reduceMotion])
    const [internalOpen, setInternalOpen] = React.useState(false)
    const [view, setView] = React.useState<SettingsView>("main")
    const menuId = React.useId()
    const viewTitleId = `${menuId}-${view}-title`

    const isControlled = open !== undefined
    const isOpen = isControlled ? open : internalOpen

    const setIsOpen = React.useCallback((v: boolean) => {
        if (isControlled) {
            onOpenChange?.(v)
        } else {
            setInternalOpen(v)
        }
    }, [isControlled, onOpenChange])

    React.useEffect(() => {
        if (!isOpen) {
            const t = setTimeout(() => setView("main"), 200)
            return () => clearTimeout(t)
        }
    }, [isOpen])

    const panelRef = React.useRef<HTMLDivElement>(null)
    const buttonRef = React.useRef<HTMLButtonElement>(null)

    // Igual que la lista de episodios: al abrir (o cambiar de vista) el foco entra al panel,
    // así con teclado o control remoto se navega el menú sin buscarlo con Tab.
    React.useEffect(() => {
        if (!isOpen) return
        const id = window.setTimeout(() => {
            // Solo la vista actual: la que sale sigue en el DOM unos 150 ms (popLayout).
            const first = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(`[data-settings-view="${view}"] button`) ?? [])
                .find((b) => b.getAttribute("aria-label") !== "Cerrar menú" && !b.closest('[inert], [aria-hidden="true"]'))
            first?.focus({ preventScroll: true })
        }, 30)
        return () => window.clearTimeout(id)
    }, [isOpen, view])

    // Al cerrar, si el foco estaba dentro del panel vuelve al botón (si no, cae a <body>).
    React.useEffect(() => {
        if (!isOpen) return
        const panel = panelRef.current
        const button = buttonRef.current
        return () => {
            if (panel?.contains(document.activeElement)) button?.focus({ preventScroll: true })
        }
    }, [isOpen])

    React.useEffect(() => {
        if (!isOpen) return
        const onPointerDown = (e: PointerEvent) => {
            if (
                panelRef.current &&
                !panelRef.current.contains(e.target as Node) &&
                buttonRef.current &&
                !buttonRef.current.contains(e.target as Node)
            ) {
                setIsOpen(false)
            }
        }
        document.addEventListener("pointerdown", onPointerDown)
        return () => document.removeEventListener("pointerdown", onPointerDown)
    }, [isOpen, setIsOpen])

    React.useEffect(() => {
        if (!isOpen) return
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.stopPropagation()
                e.stopImmediatePropagation()
                setIsOpen(false)
            }
        }
        document.addEventListener("keydown", onKey, { capture: true })
        return () => document.removeEventListener("keydown", onKey, { capture: true })
    }, [isOpen, setIsOpen])

    const getFriendlyLanguage = (lang: string) => {
        if (!lang) return "Desconocido"
        const lower = lang.trim().toLowerCase()
        if (lower === "und" || lower === "unknown") return "Desconocido"

        const codeMap: Record<string, string> = {
            spa: "es", jpn: "ja", eng: "en", fra: "fr", fre: "fr",
            ger: "de", deu: "de", ita: "it", por: "pt", rus: "ru",
            chi: "zh", zho: "zh", kor: "ko", cat: "ca", eus: "eu", glg: "gl"
        }
        const normalized = codeMap[lower] || lower

        try {
            if (typeof Intl !== "undefined" && Intl.DisplayNames) {
                const dn = new Intl.DisplayNames(["es"], { type: "language", fallback: "none" })
                const name = dn.of(normalized)
                if (name) {
                    return name.charAt(0).toUpperCase() + name.slice(1)
                }
            }
        } catch {
            // fallback if code is invalid
        }

        return lang.toUpperCase()
    }

    // Resumen de las filas "Audio" y "Subtítulos": mismo nombre que ve el usuario en la lista.
    const activeAudioPosition = audioTracks.findIndex(t => t.index === activeAudioIndex)
    const activeAudioLabel = activeAudioPosition >= 0
        ? audioTrackName(audioTracks[activeAudioPosition], activeAudioPosition, getFriendlyLanguage)
        : "Predeterminado"
    const activeSubtitlePosition = activeSubtitleIndex !== null
        ? subtitleTracks.findIndex(t => t.index === activeSubtitleIndex)
        : -1
    const activeSubtitleLabel = activeSubtitlePosition >= 0
        ? subtitleTrackName(subtitleTracks[activeSubtitlePosition], activeSubtitlePosition, getFriendlyLanguage)
        : "Desactivado"

    // Resumen de la fila "Reproducción": Maratón fuerza todos los saltos, así que
    // manda; si no, se listan los saltos activos y la velocidad.
    const autoSkipLabel = [
        autoSkipIntro ? "intro" : null,
        autoSkipOutro ? "créditos" : null,
    ].filter(Boolean).join(" y ")
    const formatUpper = mediaFormat?.toUpperCase()
    const isMovieFormat = formatUpper === "MOVIE" || formatUpper === "SPECIAL" || formatUpper === "OVA"
    const rateLabel = Math.abs(playbackRate - 1) < 0.001 ? null : `${playbackRate}x`
    const playbackSummary = (!isMovieFormat && marathonMode)
        ? ["Maratón", rateLabel].filter(Boolean).join(" · ")
        : [!isMovieFormat && autoSkipLabel ? `Salta ${autoSkipLabel}` : null, rateLabel].filter(Boolean).join(" · ") || "Normal"

    const hasQualityOptions = hlsLevels.length > 0 || sources.length > 0
    const qualityValue = hlsLevels.length > 0
        ? (activeHlsLevel === -1 ? "Automática" : (hlsLevels.find(l => l.index === activeHlsLevel)?.label ?? "Automática"))
        : (currentSourceType === "transcode"
            ? (sources.find(s => s.type === "transcode")?.title === "Direct Stream" ? "Direct Stream" : "Convertido")
            : "Original")

    const isMedia = variant === "media"
    const isMore = variant === "more"
    const menuTitle = title ?? (isMedia ? "Audio y subtítulos" : isMore ? "Más opciones" : "Configuración")

    const renderContent = () => (
        <>
            {/* ── AUDIO Y SUBTÍTULOS (un solo panel, sin submenús) ── */}
            {isMedia && (
                <SettingsLayout title={menuTitle} titleId={viewTitleId} onClose={() => setIsOpen(false)} className="md:w-[34rem]">
                    <div className="grid grid-cols-1 md:grid-cols-2 md:gap-1.5">
                        <section aria-label="Idioma de audio" className="flex flex-col">
                            <div className="px-3 pt-2 pb-1 text-xs font-semibold text-label-2">Audio</div>
                            <AudioSettings
                                audioTracks={audioTracks}
                                activeAudioIndex={activeAudioIndex}
                                onSelectAudio={onSelectAudio}
                                getFriendlyLanguage={getFriendlyLanguage}
                            />
                        </section>
                        <section aria-label="Subtítulos" className="flex flex-col border-t border-[var(--neutral-separator)] mt-1.5 pt-1.5 md:border-t-0 md:mt-0 md:pt-0 md:border-l md:pl-1.5">
                            <div className="px-3 pt-2 pb-1 text-xs font-semibold text-label-2">Subtítulos</div>
                            <SubtitleSettings
                                subtitleTracks={subtitleTracks}
                                activeSubtitleIndex={activeSubtitleIndex}
                                onSelectSubtitle={(track) => onSelectSubtitle(track)}
                                subtitleSize={subtitleSize}
                                onSubtitleSizeChange={onSubtitleSizeChange}
                                getFriendlyLanguage={getFriendlyLanguage}
                            />
                        </section>
                    </div>
                </SettingsLayout>
            )}

            {/* ── MAIN MENU ───────────────────────────────── */}
            {!isMedia && view === "main" && (
                <SettingsLayout title={menuTitle} titleId={viewTitleId} onClose={() => setIsOpen(false)}>
                    {(onOpenEpisodes || onOpenQueue || onOpenInMpv) && (
                        <div className="mb-1.5 pb-1.5 border-b border-[var(--neutral-separator)]" role="group" aria-label="Acciones de reproducción">
                            {onOpenEpisodes && (
                                <MenuButton
                                    icon={<IconNavigationList className="w-4 h-4" />}
                                    label="Episodios"
                                    onClick={() => { setIsOpen(false); onOpenEpisodes() }}
                                    rightElement={<kbd className="text-xs font-mono text-label-2">E</kbd>}
                                />
                            )}
                            {onOpenQueue && (
                                <MenuButton
                                    icon={<IconMediaQueue className="w-4 h-4" />}
                                    label="Mi lista"
                                    onClick={() => { setIsOpen(false); onOpenQueue() }}
                                    rightElement={<kbd className="text-xs font-mono text-label-2">Q</kbd>}
                                />
                            )}
                            {onOpenInMpv && (
                                <MenuButton
                                    icon={mpvPending ? <IconUiSpinner className="w-4 h-4 animate-spin" /> : <IconStatusMonitorPlay className="w-4 h-4" />}
                                    label={mpvPending ? "Abriendo en mpv…" : "Abrir en mpv"}
                                    disabled={mpvPending}
                                    onClick={() => { setIsOpen(false); onOpenInMpv() }}
                                    rightElement={<span aria-hidden="true">↗</span>}
                                />
                            )}
                        </div>
                    )}
                    {isMore && (
                        <MenuButton
                            icon={<IconMediaForward className="w-4 h-4" />}
                            label={isMovieFormat ? "Reproducción" : "Velocidad y maratón"}
                            value={playbackSummary}
                            onClick={() => setView("playback")}
                        />
                    )}
                    {!isMore && (
                        <>
                            <MenuButton
                                icon={<IconMediaVolume2 className="w-4 h-4" />}
                                label="Audio"
                                value={activeAudioLabel}
                                onClick={() => setView("audio")}
                            />
                            <MenuButton
                                icon={<IconMediaSubtitles className="w-4 h-4" />}
                                label="Subtítulos"
                                value={activeSubtitleLabel}
                                onClick={() => setView("subtitles")}
                            />
                        </>
                    )}

                    {hasQualityOptions && (
                        <MenuButton
                            icon={<IconNavigationLayers className="w-4 h-4" />}
                            label="Calidad y fuente"
                            value={qualityValue}
                            onClick={() => setView("quality")}
                        />
                    )}

                    <MenuButton
                        icon={<IconStatusMonitor className="w-4 h-4" />}
                        label="Imagen"
                        value={ASPECT_RATIO_LABELS[aspectRatio] || "Ajustado"}
                        onClick={() => setView("image")}
                    />
                    {!isMore && (
                        <MenuButton
                            icon={<IconMediaForward className="w-4 h-4" />}
                            label="Reproducción"
                            value={playbackSummary}
                            onClick={() => setView("playback")}
                        />
                    )}
                </SettingsLayout>
            )}

            {/* ── AUDIO ──────────────────────────────────── */}
            {view === "audio" && (
                <SettingsLayout
                    title="Audio"
                    titleId={viewTitleId}
                    onBack={() => setView("main")}
                    onClose={() => setIsOpen(false)}
                >
                    <AudioSettings
                        audioTracks={audioTracks}
                        activeAudioIndex={activeAudioIndex}
                        onSelectAudio={onSelectAudio}
                        getFriendlyLanguage={getFriendlyLanguage}
                    />
                </SettingsLayout>
            )}

            {/* ── SUBTÍTULOS ─────────────────────────────── */}
            {view === "subtitles" && (
                <SettingsLayout
                    title="Subtítulos"
                    titleId={viewTitleId}
                    onBack={() => setView("main")}
                    onClose={() => setIsOpen(false)}
                >
                    <SubtitleSettings
                        subtitleTracks={subtitleTracks}
                        activeSubtitleIndex={activeSubtitleIndex}
                        onSelectSubtitle={(track) => {
                            onSelectSubtitle(track)
                            setIsOpen(false)
                        }}
                        subtitleSize={subtitleSize}
                        onSubtitleSizeChange={onSubtitleSizeChange}
                        getFriendlyLanguage={getFriendlyLanguage}
                    />
                </SettingsLayout>
            )}

            {/* ── CALIDAD / FUENTE ───────────────────────── */}
            {view === "quality" && (
                <SettingsLayout
                    title="Calidad y fuente"
                    titleId={viewTitleId}
                    onBack={() => setView("main")}
                    onClose={() => setIsOpen(false)}
                >
                    {hlsLevels.length > 0 && (
                        <div className="flex flex-col border-b border-[var(--neutral-separator)] pb-2 mb-2">
                            <div className="px-3 pt-2 pb-1 text-xs font-semibold text-label-2">Resolución</div>
                            <button
                                type="button"
                                onClick={() => { onHlsLevelChange?.(-1); setIsOpen(false) }}
                                className={cn(
                                    "flex items-center justify-between w-full min-h-[44px] py-2 px-3 rounded-full transition-[background-color,color,transform] duration-fast ease-smooth-out motion-safe:active:scale-[0.97] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent",
                                    activeHlsLevel === -1 ? "bg-[var(--neutral-elev-3)] text-label-1" : "text-label-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] [@media(hover:hover)_and_(pointer:fine)]:hover:text-label-1"
                                )}
                            >
                                <span className="text-xs font-bold">Automática</span>
                                {activeHlsLevel === -1 && <IconUiCheck className="w-3.5 h-3.5" />}
                            </button>
                            {hlsLevels.map((level) => (
                                <button
                                    type="button"
                                    key={level.index}
                                    onClick={() => { onHlsLevelChange?.(level.index); setIsOpen(false) }}
                                    className={cn(
                                        "flex items-center justify-between w-full min-h-[44px] py-2 px-3 rounded-full transition-[background-color,color,transform] duration-fast ease-smooth-out motion-safe:active:scale-[0.97] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent",
                                        activeHlsLevel === level.index ? "bg-[var(--neutral-elev-3)] text-label-1" : "text-label-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] [@media(hover:hover)_and_(pointer:fine)]:hover:text-label-1"
                                    )}
                                >
                                    <span className="text-xs font-bold">{level.label}</span>
                                    {activeHlsLevel === level.index && <IconUiCheck className="w-3.5 h-3.5" />}
                                </button>
                            ))}
                        </div>
                    )}

                    {sources.length > 0 && (
                        <>
                            {hlsLevels.length > 0 && <div className="px-3 pt-2 pb-1 text-xs font-semibold text-label-2">Fuentes</div>}
                            <QualitySettings
                                sources={sources}
                                currentSourceUrl={currentSourceUrl}
                                currentSourceType={currentSourceType}
                                onSourceChange={(source) => {
                                    onSourceChange?.(source)
                                    setIsOpen(false)
                                }}
                            />
                        </>
                    )}
                </SettingsLayout>
            )}

            {/* ── IMAGEN ─────────────────────────────────── */}
            {view === "image" && (
                <SettingsLayout
                    title="Imagen"
                    titleId={viewTitleId}
                    onBack={() => setView("main")}
                    onClose={() => setIsOpen(false)}
                >
                    <div className="px-3 pt-2 pb-1 text-xs font-semibold text-label-2">Relación de aspecto</div>
                    {(["contain", "cover", "fill", "16/9", "21/9"] as const).map((ratio) => (
                        <button
                            type="button"
                            key={ratio}
                            onClick={() => onAspectRatioChange?.(ratio)}
                            className={cn(
                                "flex items-center justify-between w-full min-h-[44px] py-2 px-3 rounded-full transition-[background-color,color,transform] duration-fast ease-smooth-out motion-safe:active:scale-[0.97] cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent",
                                aspectRatio === ratio ? "bg-[var(--neutral-elev-3)] text-label-1" : "text-label-2 [@media(hover:hover)_and_(pointer:fine)]:hover:bg-[var(--neutral-elev-3)] [@media(hover:hover)_and_(pointer:fine)]:hover:text-label-1"
                            )}
                        >
                            <div className="flex flex-col items-start">
                                <span className="text-xs font-bold">{ASPECT_RATIO_LABELS[ratio]}</span>
                                <span className="text-label-sm text-label-2 mt-0.5">
                                    {ratio === "contain" && "Conserva la proporción, con barras negras"}
                                    {ratio === "cover" && "Llena la pantalla y recorta los bordes"}
                                    {ratio === "fill" && "Estira la imagen para llenar la pantalla"}
                                    {ratio === "16/9" && "Fuerza la proporción 16:9"}
                                    {ratio === "21/9" && "Para monitores ultrapanorámicos 21:9"}
                                </span>
                            </div>
                            {aspectRatio === ratio && <IconUiCheck className="w-3.5 h-3.5 shrink-0" />}
                        </button>
                    ))}
                </SettingsLayout>
            )}

            {/* ── REPRODUCCIÓN ───────────────────────────── */}
            {view === "playback" && (
                <SettingsLayout
                    title={isMore && !isMovieFormat ? "Velocidad y maratón" : "Reproducción"}
                    titleId={viewTitleId}
                    onBack={() => setView("main")}
                    onClose={() => setIsOpen(false)}
                >
                    <PlaybackSettings
                        playbackRate={playbackRate}
                        onPlaybackRateChange={onPlaybackRateChange ?? (() => {})}
                        autoSkipIntro={autoSkipIntro}
                        onAutoSkipIntroChange={onAutoSkipIntroChange ?? (() => {})}
                        autoSkipOutro={autoSkipOutro}
                        onAutoSkipOutroChange={onAutoSkipOutroChange ?? (() => {})}
                        loopEnabled={loopEnabled}
                        onLoopEnabledChange={onLoopEnabledChange ?? (() => {})}
                        autoDisableSubtitlesWhenDubbed={autoDisableSubtitlesWhenDubbed}
                        onAutoDisableSubtitlesWhenDubbedChange={onAutoDisableSubtitlesWhenDubbedChange ?? (() => {})}
                        marathonMode={marathonMode}
                        onMarathonModeChange={onMarathonModeChange}
                        controlsHideDelayMs={controlsHideDelayMs}
                        onControlsHideDelayMsChange={onControlsHideDelayMsChange}
                        mediaFormat={mediaFormat}
                        mediaId={mediaId}
                    />
                </SettingsLayout>
            )}
        </>
    )

    return (
        <div className={cn("relative", className)}>
            <button
                ref={buttonRef}
                type="button"
                onClick={(e) => { e.stopPropagation(); setIsOpen(!isOpen) }}
                aria-label={isMedia ? menuTitle : `${menuTitle} [O]`}
                title={isMedia ? menuTitle : `${menuTitle} [O]`}
                aria-haspopup="dialog"
                aria-expanded={isOpen}
                className={cn(
                    "relative",
                    PLAYER_ICON_BTN,
                    isOpen && PLAYER_ICON_BTN_ACTIVE
                )}
            >
                {isMedia
                    ? <IconMediaSubtitles className="w-4 h-4" />
                    : isMore || title === "Más opciones"
                        ? <IconUiMoreHorizontal className="w-4 h-4" />
                        : <IconUiSettings className={cn("w-4 h-4 transition-transform duration-base", isOpen && "rotate-45")} />}
                {isLoadingSubtitle && (
                    <span className="absolute -top-0.5 -right-0.5">
                        <IconUiSpinner className="w-3 h-3 text-label-1 animate-spin" />
                    </span>
                )}
            </button>

            {/* Desktop settings panel — se monta en panelContainer o anclado */}
            {(() => {
                const panel = (
                    <div
                        ref={panelRef}
                        className={cn(
                            "absolute right-0 pointer-events-auto",
                            panelContainer ? "bottom-0" : "bottom-[calc(100%+14px)] z-player-settings"
                        )}
                    >
                        <AnimatePresence>
                            {isOpen && (
                                <PresenceSurface
                                    role="dialog"
                                    aria-modal="true"
                                    data-player-settings="true"
                                    aria-labelledby={viewTitleId}
                                    initial={{ opacity: 0, y: reduceMotion ? 0 : 8 }}
                                    animate={{ opacity: 1, y: 0 }}
                                    exit={{ opacity: 0, y: reduceMotion ? 0 : 4, transition: { duration: 0.15, ease: "easeInOut" } }}
                                    transition={{ duration: reduceMotion ? 0.15 : 0.25, ease: "easeInOut" }}
                                >
                                    {/* Vistas del menú: la que sale se despega del flujo (popLayout, anclada
                                        abajo a la derecha como el panel) y la nueva llega desde el lado del
                                        gesto: +1 al entrar a un submenú, -1 al volver al principal.
                                        initial={false}: al abrir solo se ve la entrada del panel. */}
                                    <AnimatePresence
                                        mode="popLayout"
                                        initial={false}
                                        custom={view === "main" ? -1 : 1}
                                        anchorX="right"
                                        anchorY="bottom"
                                    >
                                        <PresenceSurface
                                            key={view}
                                            data-settings-view={view}
                                            custom={view === "main" ? -1 : 1}
                                            variants={viewVariants}
                                            initial="initial"
                                            animate="animate"
                                            exit="exit"
                                            transition={{ duration: reduceMotion ? 0.15 : 0.2, ease: "easeOut" }}
                                        >
                                            {renderContent()}
                                        </PresenceSurface>
                                    </AnimatePresence>
                                </PresenceSurface>
                            )}
                        </AnimatePresence>
                    </div>
                )
                return panelContainer ? createPortal(panel, panelContainer) : panel
            })()}
        </div>
    )
}
