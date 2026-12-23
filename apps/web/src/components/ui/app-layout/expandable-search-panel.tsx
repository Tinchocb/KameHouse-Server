"use client"

import * as React from "react"
import { createPortal } from "react-dom"
import { getFormatLabel } from "@/lib/helpers/media"
import { useNavigate } from "@tanstack/react-router"
import { m, AnimatePresence, useIsPresent, type HTMLMotionProps } from "framer-motion"
import { IconUiClose, IconUiSpinner, IconStatusSparkles, IconNavigationFilm, IconNavigationTv, IconTimeClock, IconArrowRight } from "@/components/ui/icons"
import { useGlobalSearch, type GlobalSearchResultItem } from "@/hooks/use-global-search"
import { useSound } from "@/hooks/use-sound"
import { cn } from "@/components/ui/core/styling"
import { useReducedMotion } from "@/components/ui/kinetics/hooks"
import { useIsMinimalistMode } from "@/lib/theme/use-classic-mode"

const RECENT_SEARCHES_KEY = "kamehouse_recent_searches"
const MAX_RECENTS = 5
const SUGGESTIONS = ["Dragon Ball Z", "Películas", "Dragon Ball Super", "Daima"]
const MINIMAL_EASE = [0.23, 1, 0.32, 1] as const
const SMOOTH_OUT = [0.22, 1, 0.36, 1] as const

function SearchSurface(props: HTMLMotionProps<"div">) {
    const isPresent = useIsPresent()
    return (
        <m.div
            {...props}
            inert={!isPresent}
            aria-hidden={!isPresent || undefined}
            style={{ ...props.style, pointerEvents: isPresent ? "auto" : "none" }}
        />
    )
}

function getStoredRecents(): string[] {
    if (typeof window === "undefined") return []
    try {
        const item = localStorage.getItem(RECENT_SEARCHES_KEY)
        const parsed: unknown = item ? JSON.parse(item) : []
        if (!Array.isArray(parsed)) return []
        const seen = new Set<string>()
        const valid: string[] = []
        for (const entry of parsed) {
            if (typeof entry !== "string") continue
            const trimmed = entry.trim()
            if (!trimmed) continue
            const key = trimmed.toLowerCase()
            if (seen.has(key)) continue
            seen.add(key)
            valid.push(trimmed)
            if (valid.length >= MAX_RECENTS) break
        }
        return valid
    } catch {
        return []
    }
}

function clearStoredRecents() {
    if (typeof window === "undefined") return
    try {
        localStorage.removeItem(RECENT_SEARCHES_KEY)
    } catch {
        // Silently ignore storage errors
    }
}

function saveStoredRecent(term: string) {
    if (!term.trim() || typeof window === "undefined") return
    try {
        const recents = getStoredRecents().filter((r) => r.toLowerCase() !== term.toLowerCase())
        const updated = [term.trim(), ...recents].slice(0, MAX_RECENTS)
        localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(updated))
    } catch {
        // Silently ignore storage errors
    }
}

function removeStoredRecent(term: string) {
    if (typeof window === "undefined") return
    try {
        const recents = getStoredRecents().filter((r) => r !== term)
        localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(recents))
    } catch {
        // Silently ignore
    }
}

interface ExpandableSearchPanelProps {
    isExpanded: boolean
    openSession: number
    onCollapse: () => void
    onReturnFocus: () => void
    containerHost: HTMLDivElement | null
}

export function ExpandableSearchPanel({
    isExpanded,
    openSession,
    onCollapse,
    onReturnFocus,
    containerHost,
}: ExpandableSearchPanelProps) {
    const { playSound } = useSound()
    const navigate = useNavigate()
    const [selectedIndex, setSelectedIndex] = React.useState<number>(-1)
    const [recentSearches, setRecentSearches] = React.useState<string[]>(() => getStoredRecents())
    const inputRef = React.useRef<HTMLInputElement>(null)
    const reduceMotion = useReducedMotion()
    const isMinimalist = useIsMinimalistMode()

    const { query, setQuery, results, isLoading, isSearchActive } = useGlobalSearch(isExpanded)

    const visibleResults = React.useMemo(() => {
        return (results || []).filter((res) => res != null).slice(0, 6)
    }, [results])

    const listId = React.useId()
    const [selectionSource, setSelectionSource] = React.useState({ results: visibleResults, query })
    // La selección pertenece a esta lista y consulta; una respuesta nueva no hereda el índice anterior.
    if (selectionSource.results !== visibleResults || selectionSource.query !== query) {
        setSelectionSource({ results: visibleResults, query })
        setSelectedIndex(-1)
    }

    const [sessionState, setSessionState] = React.useState({ isExpanded, openSession })
    if (sessionState.isExpanded !== isExpanded || sessionState.openSession !== openSession) {
        setSessionState({ isExpanded, openSession })
        setSelectedIndex(-1)
        if (isExpanded) {
            setRecentSearches(getStoredRecents())
        } else {
            setQuery("")
        }
    }

    const resultsOpen = isExpanded && isSearchActive

    React.useEffect(() => {
        if (!isExpanded) return
        const timer = window.setTimeout(() => inputRef.current?.focus(), 50)
        return () => window.clearTimeout(timer)
    }, [isExpanded])

    const handleCollapse = React.useCallback(() => {
        setQuery("")
        setSelectedIndex(-1)
        onCollapse()
    }, [setQuery, onCollapse])

    // Open full command palette
    const handleOpenFullPalette = () => {
        playSound("category", 0.3)
        handleCollapse()
        window.dispatchEvent(new CustomEvent("open-command-palette"))
    }

    const handleSelectResult = (item: GlobalSearchResultItem) => {
        if (query.trim()) {
            saveStoredRecent(query)
        }
        // Huérfanos: no tienen página de detalle; abrir la paleta completa
        // (ahí tienen acciones Cola / Pre-TC / Match).
        if ("isUnlinked" in item && item.isUnlinked) {
            handleCollapse()
            window.dispatchEvent(new CustomEvent("open-command-palette"))
            return
        }
        // Cronología: navegar a /chronology resaltando el lapso seleccionado
        if ("isChronology" in item && item.isChronology) {
            handleCollapse()
            navigate({
                to: "/chronology",
                search: { highlight: item.volumeId },
            })
            return
        }
        // Semánticos: el id navegable vive en semanticData, no en mediaId.
        if ("isSemantic" in item && item.isSemantic) {
            const sem = item.semanticData
            handleCollapse()
            if (sem.mediaType === "MOVIE") {
                navigate({ to: "/movies/$movieId", params: { movieId: String(sem.mediaId) } })
            } else {
                navigate({ to: "/series/$seriesId", params: { seriesId: String(sem.mediaId) } })
            }
            return
        }
        // El offset TMDB (+1M) NO indica película: solo formato/tipo deciden.
        const fmt = item?.media?.format?.toUpperCase()
        const isMovie =
            fmt === "MOVIE" ||
            fmt === "SPECIAL" ||
            fmt === "OVA"

        handleCollapse()
        if (isMovie) {
            navigate({ to: "/movies/$movieId", params: { movieId: String(item.mediaId) } })
        } else {
            navigate({ to: "/series/$seriesId", params: { seriesId: String(item.mediaId) } })
        }
    }

    // Navegación con teclado
    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === "ArrowDown" && resultsOpen && visibleResults.length > 0) {
            e.preventDefault()
            setSelectedIndex((prev) => (prev < visibleResults.length - 1 ? prev + 1 : 0))
            return
        }
        if (e.key === "ArrowUp" && resultsOpen && visibleResults.length > 0) {
            e.preventDefault()
            setSelectedIndex((prev) => (prev > 0 ? prev - 1 : visibleResults.length - 1))
            return
        }
        if (e.key === "Enter") {
            e.preventDefault()
            if (selectedIndex >= 0 && visibleResults[selectedIndex]) {
                handleSelectResult(visibleResults[selectedIndex] as GlobalSearchResultItem)
                return
            }
            const firstValid = visibleResults[0] as GlobalSearchResultItem | undefined
            if (firstValid) {
                handleSelectResult(firstValid)
                return
            }
            handleOpenFullPalette()
            return
        }
        if (e.key === "Escape") {
            e.preventDefault()
            handleCollapse()
            onReturnFocus()
        }
    }

    return (
        <>
            {/* Animated Input & Actions */}
            <AnimatePresence>
                {isExpanded && (
                    <m.div
                        initial={{ opacity: 0, x: reduceMotion ? 0 : -6 }}
                        animate={{
                            opacity: 1,
                            x: 0,
                            transition: { duration: reduceMotion ? 0 : isMinimalist ? 0.18 : 0.24, ease: isMinimalist ? MINIMAL_EASE : SMOOTH_OUT },
                        }}
                        exit={{
                            opacity: 0,
                            x: reduceMotion ? 0 : -4,
                            transition: { duration: reduceMotion ? 0 : isMinimalist ? 0.12 : 0.13, ease: isMinimalist ? MINIMAL_EASE : SMOOTH_OUT },
                        }}
                        className="flex-1 flex items-center min-w-0 pr-1.5 overflow-hidden"
                    >
                        <input
                            ref={inputRef}
                            type="text"
                            role="combobox"
                            aria-autocomplete="list"
                            aria-expanded={resultsOpen}
                            aria-controls={resultsOpen ? listId : undefined}
                            aria-activedescendant={resultsOpen && selectedIndex >= 0 && visibleResults[selectedIndex] ? `${listId}-option-${selectedIndex}` : undefined}
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            onKeyDown={handleKeyDown}
                            placeholder="Buscar series, películas…"
                            aria-label="Buscar series y películas"
                            data-field-embedded=""
                            className="w-full bg-transparent border-none outline-none text-xs text-on-surface placeholder:text-label-3 font-sans focus:ring-0 focus:outline-none p-0 pr-1"
                        />

                        {/* Loading indicator */}
                        {isLoading && (
                            <IconUiSpinner className="w-3 h-3 text-brand-accent animate-spin shrink-0 mx-1" />
                        )}

                        {/* Limpiar o cerrar: es la misma X, así que es un solo botón que no se
                            remonta al tipear (antes se encogía y volvía a aparecer). */}
                        <m.button
                            type="button"
                            onClick={() => {
                                if (query) {
                                    setQuery("")
                                    inputRef.current?.focus()
                                } else {
                                    handleCollapse()
                                }
                            }}
                            className="relative p-1 rounded-full text-on-surface-variant [@media(hover:hover)_and_(pointer:fine)]:hover:text-on-surface [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/10 shrink-0 cursor-pointer after:absolute after:-inset-2 after:content-['']"
                            aria-label={query ? "Limpiar búsqueda" : "Cerrar búsqueda"}
                            whileTap={reduceMotion ? undefined : { scale: isMinimalist ? 0.98 : 0.97 }}
                        >
                            <IconUiClose className="w-3 h-3" />
                        </m.button>
                    </m.div>
                )}
            </AnimatePresence>

            {/* Instant Floating Results & Recents Dropdown */}
            {containerHost && createPortal(
                <AnimatePresence>
                    {isExpanded && (
                        <SearchSurface
                            initial={{ opacity: 0, y: reduceMotion ? 0 : -6, scale: reduceMotion || isMinimalist ? 1 : 0.96 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, y: reduceMotion ? 0 : -4, scale: reduceMotion || isMinimalist ? 1 : 0.96, transition: { duration: reduceMotion ? 0 : isMinimalist ? 0.12 : 0.13, ease: isMinimalist ? MINIMAL_EASE : SMOOTH_OUT } }}
                            transition={{ duration: reduceMotion ? 0 : isMinimalist ? 0.18 : 0.24, ease: isMinimalist ? MINIMAL_EASE : SMOOTH_OUT }}
                            data-liquid-surface="panel"
                            className="glass-frosted absolute top-[calc(100%+10px)] right-0 origin-top-right w-80 sm:w-96 max-h-[70vh] flex flex-col shadow-[shadow:var(--glass-highlight-md),var(--elevation-4)] p-2.5 z-50 overflow-hidden"
                        >
                            <span role="status" className="sr-only">
                                {isLoading ? "Buscando…" : isSearchActive ? `${visibleResults.length} resultados disponibles` : "Escribe para buscar"}
                            </span>
                            <div key={isSearchActive ? "results" : "idle"} className="flex flex-col min-h-0 flex-1 animate-fade-in [animation-duration:var(--duration-quick)] [animation-timing-function:var(--ease-smooth-out)] motion-reduce:animate-none">
                                {isSearchActive ? (
                                    <>
                                        {/* Header bar */}
                                        <div className="flex items-center justify-between px-2 py-1 border-b border-[var(--neutral-separator)] text-3xs uppercase font-black tracking-widest text-on-surface-variant">
                                            <span className="flex items-center gap-1.5 text-brand-accent-readable">
                                                <IconStatusSparkles className="w-3 h-3" />
                                                Resultados instantáneos
                                            </span>
                                            <span>{results?.length || 0} encontrados</span>
                                        </div>

                                        {/* List container */}
                                        <div id={listId} data-search-results="listbox" role="listbox" aria-label="Resultados de búsqueda" aria-busy={isLoading || undefined} className="flex-1 overflow-y-auto overflow-x-hidden p-1 space-y-1 custom-scrollbar max-h-[360px]">
                                            {visibleResults.length > 0 ? (
                                                visibleResults.map((res, index) => {
                                                    const result = res as GlobalSearchResultItem
                                                    if (!result) return null
                                                    const media = result && typeof result === "object" && "media" in result ? result.media : undefined
                                                    const title = media?.titleSpanish || media?.titleRomaji || media?.titleEnglish || `Título (${result?.mediaId ?? index})`
                                                    const isMovie =
                                                        media?.format === "MOVIE" ||
                                                        media?.format === "SPECIAL" ||
                                                        media?.format === "OVA"

                                                    const isSelected = selectedIndex === index
                                                    const isChronology = "isChronology" in result && Boolean(result.isChronology)

                                                    return (
                                                        <button
                                                            type="button"
                                                            key={`${String(result?.mediaId ?? "result")}-${index}`}
                                                            id={`${listId}-option-${index}`}
                                                            role="option"
                                                            aria-selected={isSelected}
                                                            tabIndex={-1}
                                                            onMouseDown={(event) => event.preventDefault()}
                                                            onClick={() => handleSelectResult(result)}
                                                            className={cn(
                                                                "w-full group flex items-center gap-3 p-2 rounded-xl transition-[transform,background-color,border-color] duration-quick ease-smooth-out animate-fade-in [animation-duration:var(--duration-quick)] [animation-timing-function:var(--ease-smooth-out)] motion-reduce:animate-none motion-safe:active:scale-[0.99] cursor-pointer text-left",
                                                                isSelected
                                                                    ? "bg-brand-accent/20 border border-brand-accent/40"
                                                                    : "[@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/10 active:bg-white/15 border border-transparent",
                                                            )}
                                                            style={{ animationDelay: `${Math.min(index, 5) * 25}ms` }}
                                                        >
                                                            {/* Poster preview */}
                                                            <div className="w-9 h-12 rounded-lg bg-surface-container-high border border-[var(--neutral-separator)] overflow-hidden shrink-0 relative flex items-center justify-center">
                                                                {media?.posterImage ? (
                                                                    <img
                                                                        src={media.posterImage}
                                                                        alt={title}
                                                                        className="w-full h-full object-cover motion-safe:[@media(hover:hover)_and_(pointer:fine)]:group-hover:scale-105 transition-transform duration-fast ease-out-strong"
                                                                    />
                                                                ) : isChronology ? (
                                                                    <IconStatusSparkles className="w-4 h-4 text-status-warning" />
                                                                ) : isMovie ? (
                                                                    <IconNavigationFilm className="w-4 h-4 text-on-surface-variant" />
                                                                ) : (
                                                                    <IconNavigationTv className="w-4 h-4 text-on-surface-variant" />
                                                                )}
                                                            </div>

                                                            {/* Media details */}
                                                            <div className="flex-1 min-w-0">
                                                                <p
                                                                    className={cn(
                                                                        "text-xs font-bold truncate transition-colors",
                                                                        isSelected ? "text-brand-accent-readable" : "text-on-surface group-hover:text-on-surface",
                                                                    )}
                                                                >
                                                                    {title}
                                                                </p>
                                                                <div className="flex items-center gap-2 mt-1 text-3xs text-on-surface-variant">
                                                                    {media?.year && <span>{media.year}</span>}
                                                                    <span
                                                                        className={cn(
                                                                            "px-1.5 py-px rounded font-semibold uppercase tracking-wider",
                                                                            isChronology
                                                                                ? "bg-status-warning/15 text-status-warning border border-status-warning/25"
                                                                                : "bg-white/10 text-on-surface",
                                                                        )}
                                                                    >
                                                                        {isChronology ? "Cronología" : getFormatLabel(media?.format, isMovie ? "Película" : "Serie")}
                                                                    </span>
                                                                    {media && "score" in media && media.score !== undefined && media.score > 0 && (
                                                                        <span className="text-status-warning font-black">
                                                                            ★ {(media.score > 10 ? media.score / 10 : media.score).toFixed(1)}
                                                                        </span>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </button>
                                                    )
                                                })
                                            ) : !isLoading ? (
                                                <div role="presentation" className="py-8 text-center px-4">
                                                    <p className="text-xs font-medium text-on-surface">No se encontró nada</p>
                                                    <p className="text-2xs text-label-2 mt-1">Prueba con otras palabras.</p>
                                                </div>
                                            ) : null}
                                        </div>
                                    </>
                                ) : (
                                    /* Vista Idle / Vacía: Recientes y Sugerencias Rápidas */
                                    <div className="p-2 space-y-3">
                                        {/* Sugerencias rápidas */}
                                        <div className="space-y-1.5">
                                            <span className="text-2xs font-semibold text-label-2">
                                                Sugerencias
                                            </span>
                                            <div className="flex flex-wrap gap-1.5 pt-0.5">
                                                {SUGGESTIONS.map((tag) => (
                                                    <button
                                                        key={tag}
                                                        type="button"
                                                        onClick={() => {
                                                            setQuery(tag)
                                                            inputRef.current?.focus()
                                                        }}
                                                        className="group/chip px-2.5 py-1 rounded-full bg-[var(--neutral-elev-2)] hover:bg-[var(--neutral-elev-3)] border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-ring)] text-2xs font-medium text-on-surface motion-safe:active:scale-[0.97] transition-[background-color,border-color,color,transform] duration-fast ease-out-strong cursor-pointer flex items-center gap-1"
                                                    >
                                                        <span>{tag}</span>
                                                        <IconArrowRight className="w-2.5 h-2.5 text-on-surface-variant transition-transform duration-quick ease-smooth-out motion-safe:[@media(hover:hover)_and_(pointer:fine)]:group-hover/chip:translate-x-0.5" />
                                                    </button>
                                                ))}
                                            </div>
                                        </div>

                                        {/* Búsquedas recientes */}
                                        {recentSearches.length > 0 && (
                                            <div className="space-y-1.5 pt-2 border-t border-[var(--neutral-separator)]">
                                                <div className="flex items-center justify-between text-2xs font-semibold text-label-2">
                                                    <span className="flex items-center gap-1">
                                                        <IconTimeClock className="w-3 h-3 text-brand-accent" />
                                                        Recientes
                                                    </span>
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            clearStoredRecents()
                                                            setRecentSearches([])
                                                        }}
                                                        aria-label="Borrar las búsquedas recientes"
                                                        className="text-2xs font-medium text-on-surface-variant hover:text-on-surface cursor-pointer motion-safe:active:scale-[0.97] transition-[color,transform] duration-fast"
                                                    >
                                                        Borrar todo
                                                    </button>
                                                </div>
                                                <div className="space-y-1 pt-0.5">
                                                    {recentSearches.map((term) => (
                                                        <div
                                                            key={term}
                                                            className="flex items-center justify-between group/recent px-2 py-1 rounded-lg hover:bg-white/10 transition-colors duration-quick ease-smooth-out"
                                                        >
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    setQuery(term)
                                                                    inputRef.current?.focus()
                                                                }}
                                                                className="flex-1 text-left text-xs text-on-surface group-hover/recent:text-on-surface truncate cursor-pointer motion-safe:active:scale-[0.99] transition-[color,transform] duration-fast"
                                                            >
                                                                {term}
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    removeStoredRecent(term)
                                                                    setRecentSearches(getStoredRecents())
                                                                }}
                                                                className="relative text-label-2 [@media(hover:hover)_and_(pointer:fine)]:hover:text-status-error p-1 [@media(pointer:coarse)]:min-h-[36px] [@media(pointer:coarse)]:min-w-[36px] flex items-center justify-center rounded cursor-pointer motion-safe:active:scale-[0.97] transition-[color,transform] duration-fast"
                                                                aria-label={`Quitar «${term}» de recientes`}
                                                            >
                                                                <IconUiClose className="w-3 h-3" />
                                                            </button>
                                                        </div>
                                                    ))}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* Footer - Link to full command palette */}
                            <div className="pt-2 mt-1 border-t border-[var(--neutral-separator)] px-1">
                                <button
                                    type="button"
                                    onClick={handleOpenFullPalette}
                                    className="w-full py-1.5 px-2.5 rounded-lg text-left text-2xs font-semibold text-on-surface-variant hover:text-on-surface hover:bg-[var(--neutral-elev-2)] motion-safe:active:scale-[0.99] transition-[background-color,color,transform] duration-fast ease-out-strong flex items-center justify-between group cursor-pointer"
                                >
                                    <span>Búsqueda avanzada</span>
                                    <kbd className="text-3xs font-mono px-1.5 py-0.5 rounded bg-[var(--neutral-elev-2)] text-on-surface-variant border border-[var(--neutral-separator)] border-t-[var(--glass-border-top)] shadow-[shadow:var(--double-bezel-ring)]">
                                        Ctrl+K
                                    </kbd>
                                </button>
                            </div>
                        </SearchSurface>
                    )}
                </AnimatePresence>,
                containerHost,
            )}
        </>
    )
}
