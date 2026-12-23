import { useState, useEffect, useCallback } from "react"

/** Tiempo inicial (ms) que "Saltar intro" / "Saltar resumen" permanece visible antes de ocultarse automáticamente, estilo Netflix. */
export const SKIP_INTRO_AUTO_HIDE_MS = 5000

export type SkipOverlayMode = "intro" | "outro" | "recap" | "preview" | null

interface UseSkipButtonAutoHideOptions {
    skipMode: SkipOverlayMode
    /** True cuando el segmento es saltable y no hay paneles/transiciones tapándolo. */
    eligible: boolean
    controlsVisible: boolean
    isPlaying: boolean
    autoHideDelayMs?: number
}

/**
 * Oculta automáticamente la pastilla de "Saltar intro" / "Saltar resumen" tras
 * unos segundos de inactividad (como Netflix), y la vuelve a mostrar al mover
 * el cursor, pausar o mostrar los controles.
 *
 * Para "outro" (créditos / próximo episodio) y "preview" mantiene la visibilidad
 * sin auto-ocultado.
 */
export function useSkipButtonAutoHide({
    skipMode,
    eligible,
    controlsVisible,
    isPlaying,
    autoHideDelayMs = SKIP_INTRO_AUTO_HIDE_MS,
}: UseSkipButtonAutoHideOptions) {
    const shouldAutoHide = skipMode === "intro" || skipMode === "recap"
    const autoHideActive = eligible && shouldAutoHide

    const [hasInitialRevealExpired, setHasInitialRevealExpired] = useState(false)
    const [isHovered, setIsHovered] = useState(false)
    const [isFocused, setIsFocused] = useState(false)

    // Cada vez que se entra a una intro o resumen elegible se abre una ventana
    // inicial de auto-revelado (aunque los controles ya estuvieran ocultos).
    useEffect(() => {
        if (!autoHideActive) return
        const timer = setTimeout(() => {
            setHasInitialRevealExpired(true)
        }, autoHideDelayMs)
        return () => {
            clearTimeout(timer)
            setHasInitialRevealExpired(false)
        }
    }, [autoHideActive, skipMode, autoHideDelayMs])

    // Evita que un hover/foco previo quede pegado cuando el botón deja de ser elegible.
    useEffect(() => {
        if (!eligible) return
        return () => {
            setIsHovered(false)
            setIsFocused(false)
        }
    }, [eligible])

    const onMouseEnter = useCallback(() => setIsHovered(true), [])
    const onMouseLeave = useCallback(() => setIsHovered(false), [])
    const onFocus = useCallback(() => setIsFocused(true), [])
    const onBlur = useCallback(() => setIsFocused(false), [])

    const visible = eligible && (
        !shouldAutoHide ||
        !hasInitialRevealExpired ||
        controlsVisible ||
        !isPlaying ||
        isHovered ||
        isFocused
    )

    return {
        visible,
        interactionHandlers: {
            onMouseEnter,
            onMouseLeave,
            onFocus,
            onBlur,
        },
    }
}
