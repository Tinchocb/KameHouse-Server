import * as React from "react"
import { AnimatePresence, m } from "framer-motion"
import { cn } from "@/components/ui/core/styling"
import { MagneticIndicator } from "@/components/ui/kinetics/magnetic-indicator"
import { useMotionTier, useReducedMotion } from "@/components/ui/kinetics/hooks"
import { MOTION_DURATION, MOTION_EASE } from "@/components/ui/kinetics/tokens"

export interface SegmentedOption<T extends string> {
    value: T
    label: React.ReactNode
    icon?: React.ReactNode
    /** Contador opcional, se muestra atenuado a la derecha del label. */
    count?: number
    disabled?: boolean
    /** Nombre accesible cuando el label no es texto. */
    ariaLabel?: string
    /** Identidad de la pestaña y panel que controla (solo con semantics="tablist"). */
    id?: string
    panelId?: string
}

export interface SegmentedControlProps<T extends string> {
    options: ReadonlyArray<SegmentedOption<T>>
    value: T
    onChange: (value: T) => void
    /** Único por instancia visible: dos controles con el mismo layoutId se roban la pill. */
    layoutId: string
    "aria-label": string
    /**
     * `radiogroup` para elegir un modo/filtro; `tablist` cuando cada opción
     * muestra un panel distinto (el consumidor pone role="tabpanel").
     */
    semantics?: "radiogroup" | "tablist"
    /** neutral: pill blanca (§5.3). accent: pill con el color de marca/era. */
    tone?: "neutral" | "accent"
    /**
     * glass: contenedor SectionBar propio (una capa de blur).
     * inset: sin blur, para usar dentro de un panel que ya tiene glass.
     */
    surface?: "glass" | "inset"
    fullWidth?: boolean
    /** caps: mono, mayúsculas espaciadas (sobreetiqueta corta). sentence: etiqueta normal para palabras de navegación. */
    labelStyle?: "caps" | "sentence"
    /** Muestra únicamente los íconos de forma fija (sin desplegar etiquetas con hover). */
    iconOnly?: boolean
    onOptionHover?: (value: T) => void
    className?: string
}

/**
 * Segmented control canónico (DESIGN-GUIDE §5.3): pill deslizante con
 * layoutId + spring tabIndicator (480/34), touch 44px, flechas/Home/End con
 * roving tabindex y fallback sin animación para prefers-reduced-motion.
 * En equipos de gama baja (perfil eco o throttle automático) la pill no anima ni
 * lleva el brillo pesado, igual que el resto de los efectos del sistema.
 */
/**
 * Foco pendiente tras una flecha, por layoutId. Vive fuera del componente porque la ruta
 * puede remontarlo: la ficha de Series cambia de serie al pulsar la flecha y el radio nuevo
 * monta en otra instancia. Caduca para no robar el foco más tarde.
 */
const ARROW_FOCUS_TTL_MS = 5000
const arrowFocusHandoff = new Map<string, { value: string; expires: number; owner: object }>()
const armArrowFocus = (layoutId: string, value: string, owner: object) => {
    arrowFocusHandoff.set(layoutId, { value, owner, expires: Date.now() + ARROW_FOCUS_TTL_MS })
}

export function SegmentedControl<T extends string>({
    options,
    value,
    onChange,
    layoutId,
    "aria-label": ariaLabel,
    semantics = "radiogroup",
    tone = "neutral",
    surface = "glass",
    fullWidth = false,
    labelStyle = "caps",
    iconOnly = false,
    onOptionHover,
    className,
}: SegmentedControlProps<T>) {
    // Tier "full": hardware capaz y con movimiento permitido. Con cualquier otro tier la pill no anima.
    const allowFx = useMotionTier() === "full"
    const prefersReducedMotion = useReducedMotion()
    const buttonRefs = React.useRef<Array<HTMLButtonElement | null>>([])
    const [tooltipValue, setTooltipValue] = React.useState<T | null>(null)
    const tooltipTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null)
    const isTabs = semantics === "tablist"

    const clearTooltip = React.useCallback(() => {
        if (tooltipTimerRef.current !== null) {
            clearTimeout(tooltipTimerRef.current)
            tooltipTimerRef.current = null
        }
        setTooltipValue(null)
    }, [])

    React.useEffect(() => clearTooltip, [clearTooltip])

    const scheduleTooltip = (optValue: T, e: React.PointerEvent<HTMLButtonElement>) => {
        if (!iconOnly || e.pointerType === "touch") return
        if (tooltipTimerRef.current !== null) {
            clearTimeout(tooltipTimerRef.current)
        }
        tooltipTimerRef.current = setTimeout(() => {
            tooltipTimerRef.current = null
            setTooltipValue(optValue)
        }, 180)
    }

    const enabledIndexes = options.flatMap((o, i) => (o.disabled ? [] : [i]))
    const selectedIndex = options.findIndex(o => o.value === value)
    // Si el valor no está entre las opciones, el foco entra por la primera habilitada.
    const focusableIndex = selectedIndex >= 0 && !options[selectedIndex].disabled
        ? selectedIndex
        : enabledIndexes[0]

    // Tras una flecha, el radio seleccionado recibe el foco, también si el control se monta de nuevo.
    // La instancia que disparó la flecha ya tiene el foco: solo recoge el encargo una instancia distinta.
    React.useEffect(() => {
        const pending = arrowFocusHandoff.get(layoutId)
        if (!pending || pending.owner === buttonRefs || pending.value !== value) return
        arrowFocusHandoff.delete(layoutId)
        if (Date.now() <= pending.expires) buttonRefs.current[selectedIndex]?.focus()
    }, [layoutId, value, selectedIndex])

    const move = (from: number, key: string) => {
        if (enabledIndexes.length === 0) return
        const pos = enabledIndexes.indexOf(from)
        let next: number
        if (key === "Home") next = enabledIndexes[0]
        else if (key === "End") next = enabledIndexes[enabledIndexes.length - 1]
        else {
            const step = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1
            next = enabledIndexes[(pos + step + enabledIndexes.length) % enabledIndexes.length]
        }
        const target = options[next].value
        armArrowFocus(layoutId, target, buttonRefs)
        buttonRefs.current[next]?.focus()
        onChange(target)
    }

    return (
        <div
            data-compact={iconOnly ? "true" : undefined}
            data-surface={surface}
            data-tone={tone}
            role={semantics}
            aria-label={ariaLabel}
            className={cn(
                "UI-SegmentedControl_root liquid-control flex items-center gap-0.5 p-[3px] rounded-full",
                surface === "glass"
                    ? "glass-frosted-pill"
                    : "bg-[var(--neutral-elev-0)] border border-[var(--neutral-separator)]",
                fullWidth ? "w-full" : "w-fit",
                className,
            )}
        >
            {options.map((option, i) => {
                const selected = option.value === value
                const accessibleLabel = option.ariaLabel ?? (iconOnly && typeof option.label === "string" ? option.label : undefined)
                return (
                    <button
                        type="button"
                        key={option.value}
                        ref={el => { buttonRefs.current[i] = el }}
                        role={isTabs ? "tab" : "radio"}
                        id={isTabs ? option.id : undefined}
                        aria-controls={isTabs ? option.panelId : undefined}
                        aria-selected={isTabs ? selected : undefined}
                        aria-checked={isTabs ? undefined : selected}
                        aria-label={accessibleLabel}
                        disabled={option.disabled}
                        tabIndex={i === focusableIndex ? 0 : -1}
                        onClick={() => {
                            clearTooltip()
                            onChange(option.value)
                        }}
                        onPointerEnter={e => {
                            if (!option.disabled) scheduleTooltip(option.value, e)
                        }}
                        onPointerLeave={clearTooltip}
                        onPointerDown={clearTooltip}
                        onBlur={clearTooltip}
                        onKeyDown={e => {
                            if (["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
                                e.preventDefault()
                                clearTooltip()
                                move(i, e.key)
                            }
                        }}
                        onMouseEnter={onOptionHover ? () => onOptionHover(option.value) : undefined}
                        className={cn(
                            "UI-SegmentedControl_option group/seg relative h-9 rounded-full",
                            iconOnly ? "w-10 px-0" : "px-3.5",
                            labelStyle === "caps" ? "text-xs font-mono font-bold uppercase tracking-wider" : "type-label font-semibold",
                            "flex items-center justify-center gap-2 select-none cursor-pointer",
                            // active:scale-100 evita que globals.css escale el botón y deforme la medición de layoutId.
                            "transition-[color,background-color] duration-quick ease-out-strong active:scale-100",
                            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-accent",
                            "disabled:opacity-40 disabled:cursor-not-allowed",
                            fullWidth && "flex-1",
                            selected
                                ? "text-[var(--selected-fg)] font-semibold"
                                : "text-label-3 [@media(hover:hover)_and_(pointer:fine)]:hover:text-label-1",
                        )}
                    >
                        <MagneticIndicator
                            layoutId={layoutId}
                            active={selected}
                            disableAnimation={!allowFx}
                            className={cn(
                                "UI-SegmentedControl_indicator shadow-elevation-1",
                                tone === "accent" ? "bg-brand-accent text-on-primary font-semibold" : "bg-[var(--selected-bg)]"
                            )}
                        />
                        <span className="relative z-10 flex items-center justify-center gap-2 transition-transform [transition-duration:var(--duration-micro)] ease-out group-active/seg:scale-[0.94] motion-reduce:group-active/seg:scale-100 group-disabled/seg:scale-100">
                            {option.icon}
                            {!iconOnly && <span>{option.label}</span>}
                            {!iconOnly && option.count !== undefined && (
                                <span className={cn("tabular-nums", selected ? "opacity-80" : "text-label-2")}>
                                    ({option.count})
                                </span>
                            )}
                        </span>
                        {iconOnly && accessibleLabel && (
                            <span
                                aria-hidden="true"
                                className="pointer-events-none absolute top-[calc(100%+8px)] left-1/2 z-tooltip -translate-x-1/2"
                            >
                                <AnimatePresence>
                                    {tooltipValue === option.value && (
                                        <m.span
                                            key={option.value}
                                            initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -4, scale: 0.96 }}
                                            animate={prefersReducedMotion ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
                                            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -2, scale: 0.96 }}
                                            transition={{ duration: MOTION_DURATION.quick, ease: MOTION_EASE.out }}
                                            className="block sectionbar rounded-lg px-2.5 py-1 text-xs font-medium text-on-surface whitespace-nowrap"
                                        >
                                            {accessibleLabel}
                                        </m.span>
                                    )}
                                </AnimatePresence>
                            </span>
                        )}
                    </button>
                )
            })}
        </div>
    )
}
