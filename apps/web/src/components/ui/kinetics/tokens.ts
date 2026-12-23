/**
 * Escala canónica de tiempos y curvas para Framer Motion / JS.
 * Espejo exacto de `apps/web/src/styles/tokens/animation.css`.
 */
export const MOTION_DURATION = {
    stagger: 0.04,
    micro: 0.08,
    quick: 0.15,
    base: 0.25,
    medium: 0.35,
    slow: 0.4,
    verySlow: 0.5,
} as const

export const MOTION_EASE = {
    smoothOut: [0.22, 1, 0.36, 1] as const,
    out: [0.23, 1, 0.32, 1] as const,
    drawer: [0.32, 0.72, 0, 1] as const,
    expoOut: [0.16, 1, 0.3, 1] as const,
} as const
