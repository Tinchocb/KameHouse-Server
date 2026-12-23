import { AppErrorBoundary } from "@/components/shared/app-error-boundary"
import { LoadingOverlayWithLogo } from "@/components/shared/loading-overlay-with-logo"
import { NotFound } from "@/components/shared/not-found"
import { QueryClient, useIsFetching, useQueryClient } from "@tanstack/react-query"
import { createRootRouteWithContext, Outlet, redirect, useRouter, useRouterState } from "@tanstack/react-router"
import { __isTauriDesktop__ } from "@/types/constants"
import React from "react"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import type { Anime_LibraryCollection } from "@/api/generated/types"
import { AppLayout, AppLayoutContent } from "@/components/ui/app-layout/app-layout"
import { FloatingPillNav } from "@/components/ui/app-layout/floating-pill-nav"
import { ScrollEdgeBlur } from "@/components/ui/kinetics"
// TODO(liquid-glass): desactivado temporalmente hasta desarrollar la refracción Liquid Glass.
// import { LiquidGlassDefs } from "@/components/shared/liquid-glass-defs"

const CommandPalette = React.lazy(() =>
    import("@/components/ui/search/command-palette").then((m) => ({ default: m.CommandPalette }))
)
const PerformanceMonitor = React.lazy(() =>
    import("@/components/shared/performance-monitor").then((m) => ({ default: m.PerformanceMonitor }))
)
import { PageTransition } from "@/components/shared/page-transition"

import { useAppStore } from "@/lib/stores"
import { useQueueStore } from "@/lib/stores/queue-store"
import { useUIStore } from "@/lib/stores/ui-store"
import { getSafeCollectionEntries } from "@/lib/helpers/collection"
import { DynamicBackdrop } from "@/components/shared/dynamic-backdrop"
import { EraKanjiWatermark } from "@/components/shared/era-kanji-watermark"
import { useGetStatus } from "@/api/hooks/settings.hooks"
const GlobalQueueSidebar = React.lazy(() =>
    import("@/components/shared/global-queue-sidebar").then((m) => ({ default: m.GlobalQueueSidebar }))
)
const GettingStarted = React.lazy(() =>
    import("@/components/shared/getting-started").then((m) => ({ default: m.GettingStarted }))
)
import { BundleImportHost } from "@/components/shared/bundle-import-host"
import { GlobalQueuePlayerOverlay } from "@/components/video/global-queue-player-overlay"
import { useApplyCustomTheme, CustomThemeStyles } from "@/lib/theme/apply-custom-theme"
import { usePerformanceGovernor } from "@/lib/hardware/performance-governor"
import { useMotionFeaturesReady } from "@/lib/motion-features-loader"
import { useMinimalistThemeReady } from "@/lib/theme/load-minimalist-theme"
import { queueIdlePreload } from "@/lib/idle-preload-queue"

function subscribeSplashClosed(onSplashClosed: () => void): () => void {
    let disposed = false
    let splashClosedSeen = false
    let unlistenSplashClosed: (() => void) | undefined

    import("@tauri-apps/api/event")
        .then(({ listen }) =>
            listen("splash-closed", () => {
                splashClosedSeen = true
                onSplashClosed()
                // Una sola vez: el escucha ya no hace falta después.
                unlistenSplashClosed?.()
                unlistenSplashClosed = undefined
            }),
        )
        .then((unlisten) => {
            if (disposed || splashClosedSeen) unlisten()
            else unlistenSplashClosed = unlisten
        })
        .catch(() => {})

    return () => {
        disposed = true
        unlistenSplashClosed?.()
    }
}

/**
 * Aplica el tema (y la era en pantalla de Universo DB) en una hoja que no pinta nada. Así el
 * cambio de era, que ocurre cada 5 s en el hero de Inicio y en cada sección de la Cronología, no
 * re-renderiza todo el shell (barra, islas, reproductor en cola): solo esta hoja.
 */
function ThemeSync() {
    useApplyCustomTheme()
    return null
}

/**
 * Reconcilia PKs internas obsoletas persistidas en Mi Lista en cuanto la colección
 * de biblioteca está disponible en caché (antes de abrir el reproductor o el sidebar).
 */
function QueueMediaIdSync() {
    const queryClient = useQueryClient()

    React.useEffect(() => {
        const collectionKey = API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key
        const reconcile = (data: unknown) => {
            if (!data) return
            const state = useQueueStore.getState()
            if (state.playlistQueue.length === 0 && !state.activeQueuePlayItem) return
            const entries = getSafeCollectionEntries(data as Anime_LibraryCollection)
            if (entries.length > 0) {
                state.reconcileMediaIds(entries)
            }
        }

        reconcile(queryClient.getQueryData([collectionKey]))

        return queryClient.getQueryCache().subscribe((event) => {
            if (event.type !== "updated") return
            if (event.query.queryKey[0] !== collectionKey) return
            reconcile(event.query.state.data)
        })
    }, [queryClient])

    return null
}

function RootComponent() {
    return (
        <>
            <ThemeSync />
            <RootShell />
        </>
    )
}

function BootReadySync({
    status,
    isLoading,
    showInitialSetup,
    onReady,
}: {
    status: ReturnType<typeof useGetStatus>["data"]
    isLoading: boolean
    showInitialSetup: boolean
    onReady: () => void
}) {
    const queryClient = useQueryClient()
    const isCollectionFetching = useIsFetching({ queryKey: [API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key] }) > 0
    const routerIsLoading = useRouterState({ select: (s) => s.isLoading })
    const motionReady = useMotionFeaturesReady()
    const minimalistThemeReady = useMinimalistThemeReady()
    const needsMinimalistCss =
        typeof document !== "undefined" && document.documentElement.dataset.uiStyle === "classic-minimalist"

    const isReadyNow = motionReady && (!needsMinimalistCss || minimalistThemeReady) && !isLoading && !!status && (
        status.setupRequired ||
        showInitialSetup ||
        (!routerIsLoading && (!isCollectionFetching || !!queryClient.getQueryData([API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key])))
    )

    React.useEffect(() => {
        if (isReadyNow) {
            onReady()
        }
    }, [isReadyNow, onReady])

    // Safety fallback timeout: never hold splash screen longer than 1.5s after status is resolved
    React.useEffect(() => {
        if (isLoading || !status) return
        const safetyTimer = setTimeout(onReady, 1500)
        return () => clearTimeout(safetyTimer)
    }, [isLoading, status, onReady])

    return null
}

function RootShell() {
    const showInitialSetup = useAppStore(state => state.showInitialSetup)
    const setShowInitialSetup = useUIStore(state => state.setShowInitialSetup)
    const { data: status, isLoading, isError, refetch } = useGetStatus()

    const router = useRouter()
    const [isInterfaceReady, setIsInterfaceReady] = React.useState(false)
    const markInterfaceReady = React.useCallback(() => setIsInterfaceReady(true), [])

    // Gobernador de FPS: baja los efectos si el rendimiento cae de forma sostenida. Corre en producción;
    // el panel de diagnóstico (solo en desarrollo) ya no es quien lo activa.
    usePerformanceGovernor(isInterfaceReady)

    // Precarga selectiva de catálogos principales en idle tras pintar la interfaz;
    // el reproductor y el arte de lomos de /series se calientan bajo demanda en sus rutas.
    React.useEffect(() => {
        if (!isInterfaceReady) return
        const cancel = (["/series", "/movies"] as const).map((to) =>
            queueIdlePreload(`route:${to}`, () => router.preloadRoute({ to }), 0)
        )
        return () => cancel.forEach((stop) => stop())
    }, [isInterfaceReady, router])

    // Texto + progreso del splash (ver window.khLoader en index.html). El progreso
    // es monótono: las etapas solo avanzan, igual que el splash nativo de Tauri.
    React.useEffect(() => {
        const loader = window.khLoader
        if (!loader) return
        if (isLoading || !status) {
            loader.set("", 0.25)
        } else if (!isInterfaceReady) {
            loader.set("Cargando biblioteca...", 0.7)
        } else {
            loader.set("Listo", 1)
        }
    }, [isLoading, status, isInterfaceReady])

    // Once interface is ready, reveal the interface and remove the HTML loader
    // after two painted frames so layout/composition settle before lifting the splash.
    React.useEffect(() => {
        if (!isInterfaceReady) return

        const desktopApi = typeof window !== "undefined" ? window.desktop : undefined
        const loader = document.getElementById("global-loader")

        let raf1 = 0
        let raf2 = 0
        let removeTimer: ReturnType<typeof setTimeout> | undefined
        let revealed = false
        let exitStarted = false

        const removeLoader = () => {
            if (!loader) return
            loader.removeEventListener("transitionend", onLoaderExit)
            if (removeTimer) clearTimeout(removeTimer)
            loader.remove()
        }
        const onLoaderExit = (event: TransitionEvent) => {
            if (event.target === loader && event.propertyName === "opacity") removeLoader()
        }

        // La salida arranca una sola vez: tras dos cuadros pintados (o respaldo de 500 ms
        // si la pestaña está oculta) o antes si Tauri avisa "splash-closed".
        const beginExit = () => {
            if (!loader || exitStarted) return
            exitStarted = true
            loader.addEventListener("transitionend", onLoaderExit)
            loader.classList.add("is-exiting")
            // Respaldo si el navegador no emite transitionend (p. ej., pestaña oculta).
            removeTimer = setTimeout(removeLoader, 450)
        }

        const revealInterface = () => {
            if (revealed) return
            revealed = true
            if (raf1) window.cancelAnimationFrame(raf1)
            if (raf2) window.cancelAnimationFrame(raf2)
            if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
            if (desktopApi?.startup?.ready) {
                desktopApi.startup.ready()
            }
            beginExit()
        }

        const fallbackTimer = typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
            ? setTimeout(revealInterface, 500)
            : undefined

        if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
            raf1 = window.requestAnimationFrame(() => {
                raf2 = window.requestAnimationFrame(revealInterface)
            })
        } else {
            revealInterface()
        }

        const stopSplashListener = __isTauriDesktop__
            ? subscribeSplashClosed(() => {
                beginExit()
            })
            : undefined

        return () => {
            if (raf1) window.cancelAnimationFrame(raf1)
            if (raf2) window.cancelAnimationFrame(raf2)
            if (fallbackTimer) clearTimeout(fallbackTimer)
            if (removeTimer) clearTimeout(removeTimer)
            loader?.removeEventListener("transitionend", onLoaderExit)
            stopSplashListener?.()
        }
    }, [isInterfaceReady])

    // Una vez que el estado falló sin datos, el overlay de conexión no se desmonta hasta que llegue la respuesta.
    const [hasFailedBefore, setHasFailedBefore] = React.useState(false)
    if (isError && !status && !hasFailedBefore) {
        setHasFailedBefore(true)
    } else if (status && hasFailedBefore) {
        setHasFailedBefore(false)
    }

    // If server status errors completely, remove static loader and show interactive retry box
    React.useEffect(() => {
        if ((isError || hasFailedBefore) && !status) {
            const loader = document.getElementById("global-loader")
            if (loader) {
                loader.remove()
            }
        }
    }, [isError, hasFailedBefore, status])

    if (isLoading || !status) {
        // Mantener el overlay montado mientras haya error sin datos: aunque el sondeo ponga
        // isLoading en true en medio de un reintento, desmontarlo reiniciaba el aviso de conexión.
        if (isError || hasFailedBefore) {
            return <LoadingOverlayWithLogo isError refetch={refetch} />
        }
        // Anti-flash: no montar un segundo loader React sobre el HTML splash.
        // El #global-loader de index.html sigue visible hasta isInterfaceReady.
        return null
    }

    return (
        <>
            <BundleImportHost />
            {status.setupRequired || showInitialSetup ? (
                <AppLayout>
                    {!isInterfaceReady && (
                        <BootReadySync
                            status={status}
                            isLoading={isLoading}
                            showInitialSetup={showInitialSetup}
                            onReady={markInterfaceReady}
                        />
                    )}
                    <React.Suspense fallback={null}>
                        <GettingStarted status={status} onClose={() => setShowInitialSetup(false)} />
                    </React.Suspense>
                </AppLayout>
            ) : (
                <AppLayout>
                    {!isInterfaceReady && (
                        <BootReadySync
                            status={status}
                            isLoading={isLoading}
                            showInitialSetup={showInitialSetup}
                            onReady={markInterfaceReady}
                        />
                    )}
                    <SkipToContent />
                    <CustomThemeStyles />
                    {/* TODO(liquid-glass): desactivado temporalmente hasta desarrollar la refracción Liquid Glass */}
                    {/* <LiquidGlassDefs /> */}
                    <DynamicBackdrop />
                    <EraKanjiWatermark />
                    {import.meta.env.DEV && (
                        <React.Suspense fallback={null}>
                            <PerformanceMonitor />
                        </React.Suspense>
                    )}
                    <FloatingPillNav />
                    <React.Suspense fallback={null}>
                        <CommandPalette />
                    </React.Suspense>
                    <React.Suspense fallback={null}>
                        <GlobalQueueSidebar />
                    </React.Suspense>
                    <AppLayoutContent
                        className="w-full"
                    >
                        <ScrollEdgeBlur />

                        <PageTransition
                            id={MAIN_CONTENT_ID}
                            tabIndex={-1}
                            data-scroll-container="true"
                            className="flex-1 w-full overflow-y-auto outline-none pt-0 pb-[var(--chrome-bottom,0px)]"
                        >
                            <Outlet />
                        </PageTransition>
                    </AppLayoutContent>

                    <QueueMediaIdSync />
                    <GlobalQueuePlayerOverlay />
                </AppLayout>
            )}
        </>
    )
}

const MAIN_CONTENT_ID = "main-content"

/** Primer foco de Tab: salta la navegación. Foco manual en vez de navegar al
 *  hash para no tocar la URL del router. */
function SkipToContent() {
    return (
        <a
            href={`#${MAIN_CONTENT_ID}`}
            onClick={(e) => {
                e.preventDefault()
                document.getElementById(MAIN_CONTENT_ID)?.focus()
            }}
            className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[9999] focus:inline-flex focus:items-center focus:min-h-[44px] focus:px-5 focus:rounded-full focus:bg-white focus:text-black focus:text-sm focus:font-semibold focus:outline-none focus:ring-2 focus:ring-brand-accent"
        >
            Saltar al contenido
        </a>
    )
}

export const Route = createRootRouteWithContext<{
    queryClient: QueryClient
}>()({
    component: RootComponent,
    beforeLoad: ({ location }) => {
        if (location.pathname === "/") {
            throw redirect({ to: "/home" })
        }
    },
    errorComponent: AppErrorBoundary,
    notFoundComponent: NotFound,
})
