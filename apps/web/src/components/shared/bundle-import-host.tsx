import { errorText } from "@/api/client/error-messages"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { DRIVE_STATUS_QUERY_KEY } from "@/lib/drive-status"
import { importBundleFromText } from "@/lib/share-bundles"
import { useUIStore } from "@/lib/stores/ui-store"
import { useQueryClient } from "@tanstack/react-query"
import { useNavigate } from "@tanstack/react-router"
import React from "react"
import { toast } from "sonner"

const PENDING_BUNDLE_EVENT = "kamehouse:pending-bundle"

/**
 * Escucha paquetes `.kamehouse` abiertos desde el sistema operativo (doble clic en Windows)
 * tanto en el arranque inicial como al abrir otro archivo con la app ya en ejecución.
 */
export function BundleImportHost() {
    const queryClient = useQueryClient()
    const navigate = useNavigate()
    const processingRef = React.useRef(false)
    const rerunRequestedRef = React.useRef(false)

    const drainPendingBundles = React.useCallback(async () => {
        const bundlesApi = typeof window !== "undefined" ? window.desktop?.bundles : undefined
        if (!bundlesApi?.takePending) return

        if (processingRef.current) {
            rerunRequestedRef.current = true
            return
        }
        processingRef.current = true

        try {
            do {
                rerunRequestedRef.current = false
                const pending = await bundlesApi.takePending()
                for (const item of pending) {
                    try {
                        const outcome = await importBundleFromText(item.content)
                        if (outcome.kind === "drive-access") {
                            await Promise.all([
                                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.STATUS.GetStatus.key] }),
                                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.SETTINGS.GetSettings.key] }),
                                queryClient.invalidateQueries({ queryKey: DRIVE_STATUS_QUERY_KEY }),
                            ])
                            useUIStore.getState().setShowInitialSetup(false)

                            if (outcome.result.requiresAuth) {
                                useUIStore.getState().setPendingAutoConnectDrive(true)
                                toast.success(`Acceso a «${outcome.result.folderName || "Google Drive"}» cargado`, {
                                    description: "Inicia sesión con tu cuenta de Google para empezar.",
                                })
                            } else if (outcome.result.folderAccessDenied) {
                                toast.warning("Acceso cargado, pero falta permiso en Drive", {
                                    description: outcome.result.folderAccessError,
                                })
                            } else {
                                toast.success(`Carpeta «${outcome.result.folderName || "Google Drive"}» lista`, {
                                    description: outcome.result.scanStarted
                                        ? "Sincronizando episodios desde Google Drive…"
                                        : "Carpeta compartida actualizada.",
                                })
                            }

                            await navigate({
                                to: "/settings",
                                search: { tab: "library" },
                                hash: "google-drive-integration",
                            })
                        } else {
                            await Promise.all([
                                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key] }),
                                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key] }),
                                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.SETTINGS.GetSettings.key] }),
                                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.STATUS.GetStatus.key] }),
                            ])
                            toast.success("Metadatos importados", {
                                description: `${outcome.result.media} series/películas, ${outcome.result.episodes} episodios y ${outcome.result.skipTimes} tiempos de salto.`,
                            })
                        }
                    } catch (err) {
                        toast.error(errorText(err, `No se pudo importar ${item.fileName}`))
                    }
                }
            } while (rerunRequestedRef.current)
        } finally {
            processingRef.current = false
        }
    }, [navigate, queryClient])

    React.useEffect(() => {
        void drainPendingBundles()
        const desktopOn = typeof window !== "undefined" ? window.desktop?.on : undefined
        if (!desktopOn) return
        return desktopOn(PENDING_BUNDLE_EVENT, () => {
            void drainPendingBundles()
        })
    }, [drainPendingBundles])

    return null
}
