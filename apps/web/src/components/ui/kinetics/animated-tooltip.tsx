import * as React from "react"
import { m, AnimatePresence } from "framer-motion"
import { useReducedMotion } from "./hooks"
import { MOTION_DURATION, MOTION_EASE } from "./tokens"
import { cn } from "@/components/ui/core/styling"

type TooltipSide = "top" | "bottom" | "left" | "right"

interface AnimatedTooltipProps {
    content: React.ReactNode
    children: React.ReactNode
    side?: TooltipSide
}

interface TooltipAdjustment {
    side: TooltipSide
    shiftX: number
    shiftY: number
}

interface MeasureRect {
    left: number
    right: number
    top: number
    bottom: number
    width: number
    height: number
}

const VIEWPORT_MARGIN = 12
const TOOLTIP_GAP = 10

function clampShift(idealStart: number, size: number, viewportSize: number, margin: number): number {
    if (size <= 0 || viewportSize <= 0) return 0
    if (size >= viewportSize - margin * 2) {
        return Math.round((viewportSize - size) / 2 - idealStart)
    }
    const minStart = margin
    const maxStart = viewportSize - margin - size
    const clampedStart = Math.min(Math.max(idealStart, minStart), maxStart)
    return Math.round(clampedStart - idealStart)
}

/**
 * Resolves tooltip placement from the trigger bounds and viewport dimensions so
 * edge controls (e.g. player corners) never clip or overflow off-screen.
 */
export function computeTooltipPosition(
    preferredSide: TooltipSide,
    triggerRect: MeasureRect,
    tooltipSize: { width: number; height: number },
    viewport: { width: number; height: number },
): TooltipAdjustment {
    if (tooltipSize.width <= 0 || tooltipSize.height <= 0 || viewport.width <= 0 || viewport.height <= 0) {
        return { side: preferredSide, shiftX: 0, shiftY: 0 }
    }

    let side = preferredSide
    const fitsTop = triggerRect.top - TOOLTIP_GAP - tooltipSize.height >= VIEWPORT_MARGIN
    const fitsBottom = triggerRect.bottom + TOOLTIP_GAP + tooltipSize.height <= viewport.height - VIEWPORT_MARGIN
    const fitsLeft = triggerRect.left - TOOLTIP_GAP - tooltipSize.width >= VIEWPORT_MARGIN
    const fitsRight = triggerRect.right + TOOLTIP_GAP + tooltipSize.width <= viewport.width - VIEWPORT_MARGIN

    if (side === "top" && !fitsTop && fitsBottom) {
        side = "bottom"
    } else if (side === "bottom" && !fitsBottom && fitsTop) {
        side = "top"
    } else if (side === "left" && !fitsLeft) {
        if (fitsRight) side = "right"
        else if (fitsTop) side = "top"
        else side = "bottom"
    } else if (side === "right" && !fitsRight) {
        if (fitsLeft) side = "left"
        else if (fitsTop) side = "top"
        else side = "bottom"
    }

    if (side === "top" || side === "bottom") {
        const idealLeft = triggerRect.left + triggerRect.width / 2 - tooltipSize.width / 2
        const shiftX = clampShift(idealLeft, tooltipSize.width, viewport.width, VIEWPORT_MARGIN)
        const idealTop = side === "top"
            ? triggerRect.top - TOOLTIP_GAP - tooltipSize.height
            : triggerRect.bottom + TOOLTIP_GAP
        const overflowsVertical = idealTop < VIEWPORT_MARGIN || idealTop + tooltipSize.height > viewport.height - VIEWPORT_MARGIN
        const shiftY = overflowsVertical ? clampShift(idealTop, tooltipSize.height, viewport.height, VIEWPORT_MARGIN) : 0
        return { side, shiftX, shiftY }
    }

    const idealTop = triggerRect.top + triggerRect.height / 2 - tooltipSize.height / 2
    const shiftY = clampShift(idealTop, tooltipSize.height, viewport.height, VIEWPORT_MARGIN)
    const idealLeft = side === "left"
        ? triggerRect.left - TOOLTIP_GAP - tooltipSize.width
        : triggerRect.right + TOOLTIP_GAP
    const overflowsHorizontal = idealLeft < VIEWPORT_MARGIN || idealLeft + tooltipSize.width > viewport.width - VIEWPORT_MARGIN
    const shiftX = overflowsHorizontal ? clampShift(idealLeft, tooltipSize.width, viewport.width, VIEWPORT_MARGIN) : 0
    return { side, shiftX, shiftY }
}

export function AnimatedTooltip({
    content,
    children,
    side = "top",
}: AnimatedTooltipProps) {
    const [isVisible, setIsVisible] = React.useState(false)
    const [adjustment, setAdjustment] = React.useState<TooltipAdjustment>({ side, shiftX: 0, shiftY: 0 })
    const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const hoveredRef = React.useRef(false)
    const focusedRef = React.useRef(false)
    const triggerRef = React.useRef<HTMLDivElement>(null)
    const positionerRef = React.useRef<HTMLDivElement>(null)
    const tooltipId = React.useId()
    const prefersReducedMotion = useReducedMotion()
    // Un toque no debe dejar el tooltip abierto: en táctil no hay "salir con el cursor", y el
    // mouseenter/focus que dispara el toque quedaba pegado hasta tocar otra cosa (A-10).
    const lastPointerWasTouchRef = React.useRef(false)

    const handleMouseEnter = () => {
        if (timerRef.current !== null) return
        timerRef.current = setTimeout(() => {
            timerRef.current = null
            setIsVisible(true)
        }, 120)
    }

    const hide = React.useCallback(() => {
        if (timerRef.current) {
            clearTimeout(timerRef.current)
            timerRef.current = null
        }
        setIsVisible(false)
    }, [])

    const handleMouseLeave = () => {
        if (!hoveredRef.current && !focusedRef.current) hide()
    }

    React.useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            lastPointerWasTouchRef.current = false
            if (e.key === "Escape" && (isVisible || timerRef.current !== null)) {
                hide()
                e.stopPropagation()
            }
        }
        document.addEventListener("keydown", onKeyDown, true)
        return () => document.removeEventListener("keydown", onKeyDown, true)
    }, [hide, isVisible])

    React.useEffect(() => {
        return () => {
            if (timerRef.current) clearTimeout(timerRef.current)
        }
    }, [])

    React.useLayoutEffect(() => {
        if (!isVisible) return
        const triggerEl = triggerRef.current
        const positionerEl = positionerRef.current
        if (!triggerEl || !positionerEl) return

        const measure = () => {
            const triggerRect = triggerEl.getBoundingClientRect()
            const posRect = positionerEl.getBoundingClientRect()
            const tooltipWidth = positionerEl.offsetWidth || posRect.width
            const tooltipHeight = positionerEl.offsetHeight || posRect.height
            const viewportWidth = document.documentElement.clientWidth || window.innerWidth
            const viewportHeight = document.documentElement.clientHeight || window.innerHeight
            const next = computeTooltipPosition(
                side,
                triggerRect,
                { width: tooltipWidth, height: tooltipHeight },
                { width: viewportWidth, height: viewportHeight },
            )
            setAdjustment((prev) =>
                prev.side === next.side && prev.shiftX === next.shiftX && prev.shiftY === next.shiftY
                    ? prev
                    : next
            )
        }

        measure()
        window.addEventListener("resize", measure)
        window.addEventListener("scroll", measure, { capture: true, passive: true })
        let ro: ResizeObserver | undefined
        if (typeof ResizeObserver === "function") {
            const observer = new ResizeObserver(measure)
            if (typeof observer?.observe === "function") {
                ro = observer
                ro.observe(positionerEl)
                ro.observe(triggerEl)
            }
        }
        return () => {
            window.removeEventListener("resize", measure)
            window.removeEventListener("scroll", measure, true)
            if (typeof ro?.disconnect === "function") ro.disconnect()
        }
    }, [isVisible, side, content])

    if (!content) return <>{children}</>

    const effectiveSide = adjustment.side

    const initialOffset = {
        top: { y: 6 },
        bottom: { y: -6 },
        left: { x: 6 },
        right: { x: -6 },
    }[effectiveSide]

    const exitOffset = {
        top: { y: 4 },
        bottom: { y: -4 },
        left: { x: 4 },
        right: { x: -4 },
    }[effectiveSide]

    const positionClass = {
        top: "bottom-[calc(100%+10px)] left-1/2 -translate-x-1/2",
        bottom: "top-[calc(100%+10px)] left-1/2 -translate-x-1/2",
        left: "right-[calc(100%+10px)] top-1/2 -translate-y-1/2",
        right: "left-[calc(100%+10px)] top-1/2 -translate-y-1/2",
    }[effectiveSide]

    const positionStyle: React.CSSProperties = {
        maxWidth: "min(22rem, calc(100vw - 1.5rem))",
    }
    if (effectiveSide === "top" || effectiveSide === "bottom") {
        if (adjustment.shiftX !== 0) {
            positionStyle.left = `calc(50% + ${adjustment.shiftX}px)`
        }
        if (adjustment.shiftY !== 0) {
            if (effectiveSide === "top") {
                positionStyle.bottom = `calc(100% + ${TOOLTIP_GAP - adjustment.shiftY}px)`
            } else {
                positionStyle.top = `calc(100% + ${TOOLTIP_GAP + adjustment.shiftY}px)`
            }
        }
    } else {
        if (adjustment.shiftY !== 0) {
            positionStyle.top = `calc(50% + ${adjustment.shiftY}px)`
        }
        if (adjustment.shiftX !== 0) {
            if (effectiveSide === "left") {
                positionStyle.right = `calc(100% + ${TOOLTIP_GAP - adjustment.shiftX}px)`
            } else {
                positionStyle.left = `calc(100% + ${TOOLTIP_GAP + adjustment.shiftX}px)`
            }
        }
    }

    return (
        <div
            ref={triggerRef}
            role="group"
            className="relative inline-flex items-center justify-center"
            onPointerDown={(e) => {
                lastPointerWasTouchRef.current = e.pointerType === "touch"
                if (lastPointerWasTouchRef.current) {
                    hoveredRef.current = false
                    focusedRef.current = false
                    hide()
                }
            }}
            onPointerEnter={(e) => {
                if (e.pointerType !== "touch") {
                    hoveredRef.current = true
                    handleMouseEnter()
                }
            }}
            onPointerLeave={(e) => {
                if (e.pointerType !== "touch") {
                    hoveredRef.current = false
                    handleMouseLeave()
                }
            }}
            onFocus={() => {
                if (!lastPointerWasTouchRef.current) {
                    focusedRef.current = true
                    handleMouseEnter()
                }
            }}
            onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    focusedRef.current = false
                    handleMouseLeave()
                }
            }}
        >
            {React.isValidElement<{ "aria-describedby"?: string }>(children)
                ? React.cloneElement(children, {
                    "aria-describedby": [children.props["aria-describedby"], isVisible ? tooltipId : undefined].filter(Boolean).join(" ") || undefined,
                })
                : children}
            {/* El posicionador estático conserva -translate-x/y-1/2 sin que el transform inline de Framer Motion lo pise. */}
            <div
                ref={positionerRef}
                className={cn(
                    "absolute pointer-events-none z-tooltip w-max select-none",
                    positionClass
                )}
                style={positionStyle}
            >
                <AnimatePresence>
                    {isVisible && (
                        <m.div
                            id={tooltipId}
                            role="tooltip"
                            aria-hidden={!isVisible}
                            initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, ...initialOffset, scale: 0.98 }}
                            animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, x: 0, y: 0, scale: 1 }}
                            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, ...exitOffset, scale: 0.98 }}
                            // Tween de tokens (animation.css: "tooltip appear"): --duration-quick + --ease-out.
                            // Antes, un spring suelto 420/28 fuera de los presets.
                            transition={{ duration: MOTION_DURATION.quick, ease: MOTION_EASE.out }}
                            className={cn(
                                "px-2.5 py-1 rounded-xl",
                                "sectionbar",
                                "text-on-surface text-xs font-medium",
                                "w-max max-w-full whitespace-normal text-center select-none"
                            )}
                        >
                            {content}
                        </m.div>
                    )}
                </AnimatePresence>
            </div>
        </div>
    )
}

AnimatedTooltip.displayName = "AnimatedTooltip"
