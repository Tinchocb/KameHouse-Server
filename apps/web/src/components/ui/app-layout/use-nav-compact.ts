import * as React from "react"
import { useUIStore } from "@/lib/stores/ui-store"
import { useMediaQuery } from "@/hooks/use-media-query"
import {
    INITIAL_NAV_SCROLL_STATE,
    nextNavScrollState,
    resolveNavCompact,
    type NavScrollState,
} from "@/lib/nav-compact"

const SCROLL_SELECTOR = '[data-scroll-container="true"]'
/** Espera antes de volver a compactar al sacar el puntero: evita parpadeo al cruzar el borde. */
const LEAVE_DELAY_MS = 160

interface NavCompactSnapshot {
    scrollCompact: boolean
    pointerInside: boolean
    focusInside: boolean
}

const SERVER_SNAPSHOT: NavCompactSnapshot = {
    scrollCompact: false,
    pointerInside: false,
    focusInside: false,
}

let snapshot: NavCompactSnapshot = SERVER_SNAPSHOT
let scrollState: NavScrollState = INITIAL_NAV_SCROLL_STATE
let raf = 0
let pending: HTMLElement | null = null
let leaveTimer: ReturnType<typeof setTimeout> | null = null
const subscribers = new Set<() => void>()

function emit(patch: Partial<NavCompactSnapshot>) {
    const nextScrollCompact = patch.scrollCompact ?? snapshot.scrollCompact
    const nextPointerInside = patch.pointerInside ?? snapshot.pointerInside
    const nextFocusInside = patch.focusInside ?? snapshot.focusInside
    if (
        nextScrollCompact === snapshot.scrollCompact &&
        nextPointerInside === snapshot.pointerInside &&
        nextFocusInside === snapshot.focusInside
    ) {
        return
    }
    snapshot = {
        scrollCompact: nextScrollCompact,
        pointerInside: nextPointerInside,
        focusInside: nextFocusInside,
    }
    for (const listener of subscribers) listener()
}

function applyScroll() {
    raf = 0
    if (!pending || useUIStore.getState().navDensity !== "auto") return
    const next = nextNavScrollState(scrollState, pending.scrollTop)
    scrollState = next
    emit({ scrollCompact: next.compact })
}

function onScroll(e: Event) {
    if (useUIStore.getState().navDensity !== "auto") return
    const target = e.target
    // Solo el scroll de la página: ignora carruseles horizontales, menús y listas internas.
    if (!(target instanceof HTMLElement) || !target.matches(SCROLL_SELECTOR)) return
    pending = target
    if (!raf) raf = requestAnimationFrame(applyScroll)
}

function subscribe(listener: () => void): () => void {
    subscribers.add(listener)
    if (subscribers.size === 1) {
        window.addEventListener("scroll", onScroll, { capture: true, passive: true })
    }
    return () => {
        subscribers.delete(listener)
        if (subscribers.size === 0) {
            window.removeEventListener("scroll", onScroll, { capture: true })
            if (raf) {
                cancelAnimationFrame(raf)
                raf = 0
            }
            if (leaveTimer) {
                clearTimeout(leaveTimer)
                leaveTimer = null
            }
            pending = null
            scrollState = INITIAL_NAV_SCROLL_STATE
            snapshot = SERVER_SNAPSHOT
        }
    }
}

function getSnapshot(): NavCompactSnapshot {
    return snapshot
}

function getServerSnapshot(): NavCompactSnapshot {
    return SERVER_SNAPSHOT
}

const handlers = {
    onPointerEnter: (e: React.PointerEvent) => {
        // Con el dedo no hay "encima": un toque no debe dejar la barra abierta.
        if (e.pointerType !== "mouse" && e.pointerType !== "pen") return
        if (leaveTimer) clearTimeout(leaveTimer)
        leaveTimer = null
        emit({ pointerInside: true })
    },
    onPointerLeave: () => {
        if (leaveTimer) clearTimeout(leaveTimer)
        leaveTimer = setTimeout(() => {
            leaveTimer = null
            emit({ pointerInside: false })
        }, LEAVE_DELAY_MS)
    },
    // Solo foco de teclado: tras un clic el foco queda en el enlace y mantendría la barra abierta.
    onFocus: (e: React.FocusEvent) => {
        if (e.target instanceof HTMLElement && e.target.matches(":focus-visible")) {
            emit({ focusInside: true })
        }
    },
    onBlur: (e: React.FocusEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            emit({ focusInside: false })
        }
    },
}

/**
 * Estado compacto (solo íconos) compartido entre las islas flotantes y los controles
 * que se alinean con ellas. Sigue el scroll de la página con histéresis, se abre mientras
 * el puntero está encima o el foco de teclado está dentro, y respeta "Barra de navegación"
 * de Ajustes.
 */
export function useNavCompact() {
    const density = useUIStore((s) => s.navDensity)
    const { scrollCompact, pointerInside, focusInside } = React.useSyncExternalStore(
        subscribe,
        getSnapshot,
        getServerSnapshot,
    )

    const compact = resolveNavCompact({
        density,
        scrollCompact,
        engaged: pointerInside || focusInside,
    })
    return { compact, handlers }
}

/** ¿La ventana es al menos `px` de ancho? Con `defaultValue` fuera del navegador (SSR/tests). */
export function useMinWidth(px: number, defaultValue = true): boolean {
    return useMediaQuery(`(min-width: ${px}px)`, defaultValue)
}
