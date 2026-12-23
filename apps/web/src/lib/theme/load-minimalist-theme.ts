import * as React from "react"

/**
 * Carga diferida de la hoja de estilos del tema Minimalista (`classic-minimalist.css`).
 *
 * El CSS (~125 KB sin minificar) solo se descarga cuando el usuario entra con
 * `data-ui-style="classic-minimalist"`, precalienta la opción en Ajustes o cambia
 * a ese tema en tiempo de ejecución. Si la descarga falla, reintenta una vez.
 */

type Importer = () => Promise<unknown>

// Nombre de chunk estable para identificarlo en `static/css/async/` y excluirlo del precache inicial de la PWA.
const defaultImporter: Importer = () =>
    import(/* webpackChunkName: "theme-classic-minimalist" */ "@/styles/themes/classic-minimalist.css")

let importer: Importer = defaultImporter
let promise: Promise<void> | null = null
let ready = false
const listeners = new Set<() => void>()

function notify() {
    for (const l of listeners) l()
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => {
        listeners.delete(listener)
    }
}

/** Pide el chunk CSS de Minimalista (deduplicado; reintenta una vez si falla). */
export function loadMinimalistTheme(): Promise<void> {
    if (ready) return Promise.resolve()
    if (!promise) {
        const current = importer()
            .catch(() => importer())
            .then(() => {
                if (promise === current) {
                    ready = true
                    notify()
                }
            })
            .catch((error) => {
                if (promise === current) {
                    promise = null
                }
                throw error
            })
        promise = current
    }
    return promise
}

/** true cuando `classic-minimalist.css` ya terminó de cargarse. */
export function isMinimalistThemeReady(): boolean {
    return ready
}

/** Suscripción reactiva al estado de carga de `classic-minimalist.css`. */
export function useMinimalistThemeReady(): boolean {
    return React.useSyncExternalStore(subscribe, isMinimalistThemeReady, isMinimalistThemeReady)
}

/** Solo para tests. */
export function __resetMinimalistThemeForTests(next?: Importer) {
    importer = next ?? defaultImporter
    promise = null
    ready = false
}
