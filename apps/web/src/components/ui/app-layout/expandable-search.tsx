"use client"

import * as React from "react"
import { m } from "framer-motion"
import { IconNavigationSearch } from "@/components/ui/icons"
import { useSound } from "@/hooks/use-sound"
import { cn } from "@/components/ui/core/styling"
import { useReducedMotion } from "@/components/ui/kinetics/hooks"
import { useIsMinimalistMode } from "@/lib/theme/use-classic-mode"

const loadExpandableSearchPanel = () => import("./expandable-search-panel")

const LazyExpandableSearchPanel = React.lazy(() =>
    loadExpandableSearchPanel().then((m) => ({ default: m.ExpandableSearchPanel })),
)

function preloadExpandableSearchPanel() {
    void loadExpandableSearchPanel()
}

interface ExpandableSearchProps {
    onExpandedChange?: (expanded: boolean) => void
}

export function ExpandableSearch(props: ExpandableSearchProps = {}) {
    const { onExpandedChange } = props
    const { playSound } = useSound()
    const [isExpanded, setIsExpanded] = React.useState(false)
    const [hasOpened, setHasOpened] = React.useState(false)
    const [openSession, setOpenSession] = React.useState(0)
    const [containerHost, setContainerHost] = React.useState<HTMLDivElement | null>(null)
    const containerRef = React.useRef<HTMLDivElement>(null)
    const triggerRef = React.useRef<HTMLButtonElement>(null)
    const reduceMotion = useReducedMotion()
    const isMinimalist = useIsMinimalistMode()

    const setContainerRefs = React.useCallback((node: HTMLDivElement | null) => {
        containerRef.current = node
        setContainerHost(node)
    }, [])

    const returnFocusToTrigger = React.useCallback(() => {
        triggerRef.current?.focus({ preventScroll: true })
    }, [])

    // Expand handler
    const handleExpand = () => {
        if (!isExpanded) {
            // La franja de Minimalista admite la búsqueda superpuesta desde 768 px.
            // Las islas de los otros temas mantienen su límite anterior.
            if (typeof window !== "undefined" && window.innerWidth < (isMinimalist ? 768 : 1024)) {
                playSound("category", 0.3)
                window.dispatchEvent(new CustomEvent("open-command-palette"))
                return
            }
            playSound("category", 0.3)
            setHasOpened(true)
            setIsExpanded(true)
            setOpenSession((n) => n + 1)
            onExpandedChange?.(true)
        }
    }

    // Collapse handler
    const handleCollapse = React.useCallback(() => {
        setIsExpanded(false)
        onExpandedChange?.(false)
    }, [onExpandedChange])

    // Click outside listener to collapse
    React.useEffect(() => {
        const handleClickOutside = (e: MouseEvent) => {
            if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
                handleCollapse()
            }
        }

        const handleEscape = (e: KeyboardEvent) => {
            if (e.key === "Escape" && isExpanded) {
                handleCollapse()
                triggerRef.current?.focus({ preventScroll: true })
            }
        }

        if (isExpanded) {
            document.addEventListener("mousedown", handleClickOutside)
            document.addEventListener("keydown", handleEscape)
        }

        return () => {
            document.removeEventListener("mousedown", handleClickOutside)
            document.removeEventListener("keydown", handleEscape)
        }
    }, [isExpanded, handleCollapse])

    return (
        <div ref={setContainerRefs} data-expanded={isExpanded} className="expandable-search relative flex items-center">
            {/* Cápsula: el ancho pasa por una transición CSS con tokens y no por un spring de
                framer que escribía el estilo en cada cuadro. Es `width` porque la isla tiene que
                crecer con el buscador; el alto es fijo (h-8), así que no hay salto vertical.
                Con movimiento reducido la regla global deja la transición en 0. */}
            <div
                className={cn(
                    "expandable-search-field relative flex items-center h-8 [@media(pointer:coarse)]:h-11 rounded-full border overflow-hidden",
                    "transition-[width,background-color,border-color,box-shadow] duration-base ease-smooth-out",
                    // Foco de teclado en la cápsula (el input lleva data-field-embedded y no dibuja el suyo).
                    "has-[input:focus-visible]:outline has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:[outline-color:hsl(var(--focus-ring)/0.9)]",
                    isExpanded
                        ? "w-[184px] xl:w-[260px] bg-[var(--neutral-elev-2)] border-[var(--glass-border-strong)] shadow-glass-highlight-md"
                        : "w-9 [@media(pointer:coarse)]:w-11 bg-transparent border-transparent",
                )}
            >
                {/* Search Icon Trigger - Zero Shift geometry */}
                <m.button
                    ref={triggerRef}
                    type="button"
                    onClick={handleExpand}
                    onPointerEnter={preloadExpandableSearchPanel}
                    onFocus={preloadExpandableSearchPanel}
                    aria-label="Buscar"
                    aria-keyshortcuts="Control+K"
                    title={isExpanded ? undefined : "Buscar (Ctrl+K)"}
                    whileTap={reduceMotion ? undefined : { scale: isMinimalist ? 0.98 : 0.97 }}
                    className={cn(
                        "w-8 h-8 [@media(pointer:coarse)]:w-11 [@media(pointer:coarse)]:h-11 rounded-full flex items-center justify-center shrink-0 cursor-pointer transition-colors duration-quick ease-out-strong",
                        isExpanded
                            ? "text-brand-accent-readable"
                            : "text-on-surface-variant [@media(hover:hover)_and_(pointer:fine)]:hover:text-on-surface [@media(hover:hover)_and_(pointer:fine)]:hover:bg-white/10",
                    )}
                >
                    <IconNavigationSearch className="w-3.5 h-3.5" />
                </m.button>

                {/* Expanded Panel & Results (lazy) */}
                {hasOpened && (
                    <React.Suspense fallback={null}>
                        <LazyExpandableSearchPanel
                            isExpanded={isExpanded}
                            openSession={openSession}
                            onCollapse={handleCollapse}
                            onReturnFocus={returnFocusToTrigger}
                            containerHost={containerHost}
                        />
                    </React.Suspense>
                )}
            </div>
        </div>
    )
}
