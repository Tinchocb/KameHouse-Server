import * as React from "react"
import { IconButton } from "@/components/ui/button"
import { IconNavigationChevronLeft, IconNavigationChevronRight } from "@/components/ui/icons"
import { cn } from "@/components/ui/core/styling"
import { useScrollReveal } from "@/components/ui/kinetics/scroll-reveal"
import type { Continuity_WatchHistory } from "@/api/generated/types"
import { MovieCard } from "../-MovieCard"
import type { MovieEntry } from "../index"

/** Filas que se muestran como máximo por sección: más allá de esto la grilla ya cumple. */
const MAX_ROW_ITEMS = 20

interface MovieShelfProps {
    title: string
    count: number
    children: React.ReactNode
}

/**
 * Fila horizontal con scroll (snap) y flechas solo con puntero fino. En táctil se
 * desliza con el dedo; con teclado, cada tarjeta es una parada de Tab y el
 * navegador desplaza la fila hasta la tarjeta enfocada.
 */
function MovieShelf({ title, count, children }: MovieShelfProps) {
    const sectionRef = React.useRef<HTMLElement>(null)
    useScrollReveal(sectionRef)
    const scrollerRef = React.useRef<HTMLDivElement>(null)
    const edgesRafRef = React.useRef<number>(0)
    const [edges, setEdges] = React.useState({ start: true, end: true })
    const headingId = React.useId()

    const flushEdges = React.useCallback(() => {
        edgesRafRef.current = 0
        const el = scrollerRef.current
        if (!el) return
        const nextStart = el.scrollLeft <= 4
        const nextEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 4
        setEdges((prev) => (prev.start === nextStart && prev.end === nextEnd ? prev : { start: nextStart, end: nextEnd }))
    }, [])

    const updateEdges = React.useCallback(() => {
        if (edgesRafRef.current) return
        edgesRafRef.current = requestAnimationFrame(flushEdges)
    }, [flushEdges])

    React.useEffect(() => {
        const el = scrollerRef.current
        if (!el) return
        flushEdges()
        const observer = new ResizeObserver(updateEdges)
        observer.observe(el)
        return () => {
            observer.disconnect()
            if (edgesRafRef.current) {
                cancelAnimationFrame(edgesRafRef.current)
                edgesRafRef.current = 0
            }
        }
    }, [flushEdges, updateEdges, count])

    const scrollByPage = (dir: -1 | 1) => {
        const el = scrollerRef.current
        if (!el) return
        const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches
        el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: reduce ? "auto" : "smooth" })
    }

    const canScroll = !(edges.start && edges.end)

    return (
        <section ref={sectionRef} aria-labelledby={headingId} className="relative group/shelf">
            <div className="flex items-center justify-between gap-3 mb-1 px-1 min-h-8">
                <h2 id={headingId} className="text-base sm:text-lg font-semibold text-on-surface">
                    {title}
                </h2>
                <div className="flex items-center gap-2">
                    <span className="text-2xs font-semibold tabular-nums text-label-2">
                        {count} {count === 1 ? "película" : "películas"}
                    </span>
                    {/* Flechas solo con puntero fino y si la fila desborda; en táctil se desliza con el dedo. */}
                    {canScroll && (
                        <div className="hidden [@media(hover:hover)_and_(pointer:fine)]:flex items-center gap-1.5">
                            <IconButton
                                intent="secondary"
                                size="sm"
                                aria-label={`Anteriores: ${title}`}
                                tabIndex={-1}
                                disabled={edges.start}
                                onClick={() => scrollByPage(-1)}
                                className="transition-opacity duration-base ease-smooth-out"
                                icon={<IconNavigationChevronLeft className="w-4 h-4" />}
                            />
                            <IconButton
                                intent="secondary"
                                size="sm"
                                aria-label={`Siguientes: ${title}`}
                                tabIndex={-1}
                                disabled={edges.end}
                                onClick={() => scrollByPage(1)}
                                className="transition-opacity duration-base ease-smooth-out"
                                icon={<IconNavigationChevronRight className="w-4 h-4" />}
                            />
                        </div>
                    )}
                </div>
            </div>

            <div className="relative">
                <div
                    ref={scrollerRef}
                    onScroll={updateEdges}
                    role="list"
                    // Relleno arriba y a los lados: el overflow-x recorta también en vertical y comería la elevación en hover.
                    className="flex gap-3.5 overflow-x-auto snap-x snap-mandatory scroll-px-2 pt-3 pb-3 -mx-2 px-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden overscroll-x-contain"
                >
                    {children}
                </div>
                <div
                    aria-hidden="true"
                    className={cn(
                        "pointer-events-none absolute inset-y-0 -left-2 w-10 z-10 transition-opacity duration-base ease-smooth-out motion-reduce:transition-none",
                        !edges.start ? "opacity-100" : "opacity-0",
                    )}
                    style={{ background: "linear-gradient(to right, color-mix(in srgb, var(--bg-primary, #08080a) 75%, transparent), transparent)" }}
                />
                <div
                    aria-hidden="true"
                    className={cn(
                        "pointer-events-none absolute inset-y-0 -right-2 w-10 z-10 transition-opacity duration-base ease-smooth-out motion-reduce:transition-none",
                        !edges.end ? "opacity-100" : "opacity-0",
                    )}
                    style={{ background: "linear-gradient(to left, color-mix(in srgb, var(--bg-primary, #08080a) 75%, transparent), transparent)" }}
                />
            </div>
        </section>
    )
}

interface MoviesRowsProps {
    watchHistory: Continuity_WatchHistory | undefined
    /** Ya clasificadas por estado (la página las calcula una sola vez para filtros y filas). */
    watchedMovies: MovieEntry[]
    handleMovieClick: (mediaId: number) => void
    handleHoverCard: (entry: MovieEntry | null) => void
}

/**
 * Secciones sobre la grilla: "Para ver de nuevo". Solo se
 * muestran si hay algo que poner (sin datos de visionado no aparece nada) y las
 * monta la página únicamente cuando no hay filtros activos.
 */
export const MoviesRows = React.memo(function MoviesRows({ watchHistory, watchedMovies, handleMovieClick, handleHoverCard }: MoviesRowsProps) {
    const sections = [
        { key: "again", title: "Para ver de nuevo", items: watchedMovies },
    ].filter((s) => s.items.length > 0)

    if (sections.length === 0) return null

    return (
        <div className="space-y-8">
            {sections.map((section) => (
                <MovieShelf key={section.key} title={section.title} count={section.items.length}>
                    {section.items.slice(0, MAX_ROW_ITEMS).map((entry, idx) => (
                        <div
                            key={entry.mediaId}
                            role="listitem"
                            className="w-36 sm:w-40 lg:w-44 shrink-0 snap-start"
                        >
                            <MovieCard
                                entry={entry}
                                era={entry.era}
                                eraId={entry.eraId}
                                isWideDrawer={false}
                                priority={idx < 5}
                                watchHistoryItem={entry.mediaId == null ? undefined : watchHistory?.[entry.mediaId]}
                                initial={false}
                                onClick={handleMovieClick}
                                onHoverCard={handleHoverCard}
                            />
                        </div>
                    ))}
                </MovieShelf>
            ))}
        </div>
    )
})
