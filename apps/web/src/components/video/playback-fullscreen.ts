type WebkitDocument = Document & {
    webkitFullscreenElement?: Element | null
    webkitExitFullscreen?: () => Promise<void> | void
}

type WebkitElement = HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void
}

export function isPlaybackFullscreen(): boolean {
    if (typeof document === "undefined") return false
    const doc = document as WebkitDocument
    return Boolean(doc.fullscreenElement || doc.webkitFullscreenElement)
}

/**
 * Solicita pantalla completa de forma segura. Llamarlo de forma síncrona dentro
 * del gesto de clic/teclado asegura que el navegador autorice el fullscreen incluso
 * si el reproductor carga de manera perezosa o detrás de una View Transition.
 */
export function requestPlaybackFullscreen(target?: HTMLElement | null): void {
    if (typeof document === "undefined") return
    if (isPlaybackFullscreen()) return

    const el = (target ?? document.documentElement) as WebkitElement | null
    if (!el) return

    try {
        if (typeof el.requestFullscreen === "function") {
            const res = el.requestFullscreen()
            if (res && typeof res.catch === "function") {
                res.catch((err: unknown) => {
                    console.warn("Fullscreen request failed:", err)
                })
            }
            return
        }
        if (typeof el.webkitRequestFullscreen === "function") {
            const res = el.webkitRequestFullscreen()
            if (res && typeof res.catch === "function") {
                res.catch((err: unknown) => {
                    console.warn("Webkit fullscreen request failed:", err)
                })
            }
        }
    } catch (err) {
        console.warn("Fullscreen error:", err)
    }
}

export function exitPlaybackFullscreen(): void {
    if (typeof document === "undefined") return
    if (!isPlaybackFullscreen()) return

    const doc = document as WebkitDocument
    try {
        if (typeof doc.exitFullscreen === "function") {
            const res = doc.exitFullscreen()
            if (res && typeof res.catch === "function") {
                res.catch((err: unknown) => {
                    console.warn("Exit fullscreen failed:", err)
                })
            }
            return
        }
        if (typeof doc.webkitExitFullscreen === "function") {
            const res = doc.webkitExitFullscreen()
            if (res && typeof res.catch === "function") {
                res.catch((err: unknown) => {
                    console.warn("Webkit exit fullscreen failed:", err)
                })
            }
        }
    } catch (err) {
        console.warn("Exit fullscreen error:", err)
    }
}
