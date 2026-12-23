
import { useApiWebSocketUrl } from "@/api/client/use-api-websocket-url"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { isWebSocketMessage, WSEvents, ScannerMessage } from "@/lib/server/ws-events"
import { isScanCompletedStatus, translateScanStatus } from "@/lib/server/scan-status"
import { DRIVE_STATUS_QUERY_KEY, type DriveStatusResponse } from "@/lib/drive-status"
import { toast } from "sonner"
import { useQueryClient } from "@tanstack/react-query"
import { useScannerStore, type ScanEvent, type ScannerState } from "@/lib/stores/scanner-store"
import React, { useCallback, useEffect, useRef } from "react"
import useWebSocket, { ReadyState } from "react-use-websocket"
import { getWebSocketProtocols } from "@/api/client/auth"
import { useGetStatus } from "@/api/hooks/settings.hooks"

function safeId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID()
    }
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
        return [...crypto.getRandomValues(new Uint8Array(16))]
            .map(b => b.toString(16).padStart(2, "0"))
            .join("")
    }
    return `${Date.now()}-${Math.random().toString(36).substring(2, 11)}`
}

const WebsocketBridge = React.memo(function WebsocketBridge() {
    const queryClient = useQueryClient()
    const setEvents = useScannerStore(state => state.setEvents)
    const setScannerState = useScannerStore(state => state.setScannerState)

    // Batching queues for throttling updates to at most once per 500ms
    const eventQueue = useRef<ScanEvent[]>([])
    const stateUpdateRef = useRef<Partial<ScannerState>>({})
    const flushTimeout = useRef<NodeJS.Timeout | null>(null)
    const invalidationTimeout = useRef<NodeJS.Timeout | null>(null)
    const pendingInvalidationMediaIdRef = useRef<number | string | null | undefined>(undefined)

    const debouncedInvalidateLibrary = useCallback((mediaId?: number | string) => {
        if (mediaId !== undefined) {
            if (pendingInvalidationMediaIdRef.current === undefined) {
                pendingInvalidationMediaIdRef.current = mediaId
            } else if (pendingInvalidationMediaIdRef.current !== mediaId) {
                pendingInvalidationMediaIdRef.current = null
            }
        } else {
            pendingInvalidationMediaIdRef.current = null
        }

        if (invalidationTimeout.current) clearTimeout(invalidationTimeout.current)
        invalidationTimeout.current = setTimeout(() => {
            const targetMediaId = pendingInvalidationMediaIdRef.current
            pendingInvalidationMediaIdRef.current = undefined
            queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key] })
            if (targetMediaId !== undefined && targetMediaId !== null) {
                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key, String(targetMediaId)] })
            } else {
                queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_ENTRIES.GetAnimeEntry.key] })
            }
            invalidationTimeout.current = null
        }, 1200)
    }, [queryClient])

    // Se recalcula cuando Tauri resuelve el puerto del sidecar
    const wsUrl = useApiWebSocketUrl()

    // Exponential backoff with cap and jitter for WS reconnection
    // Base: 3s, max: 30s, with ±25% jitter to avoid thundering herd
    const reconnectInterval = React.useCallback((attempt: number) => {
        const base = 3000
        const max = 30000
        const exponential = Math.min(base * Math.pow(1.5, attempt), max)
        const jitter = exponential * 0.25 * (Math.random() * 2 - 1) // ±25%
        return Math.floor(exponential + jitter)
    }, [])

    // Reutiliza la query viva `useGetStatus` compartida con RootShell (excluida de IndexedDB),
    // evitando una segunda petición /api/v1/status paralela durante el arranque.
    const { data: status } = useGetStatus()
    const isBackendReady = Boolean(status)

    const flushUpdates = useCallback(() => {
        // Flush events array sin copiar ni recortar más allá del límite de 5000 entradas
        if (eventQueue.current.length > 0) {
            const newEvents = [...eventQueue.current]
            eventQueue.current = []
            setEvents(prev =>
                newEvents.length >= 5000
                    ? newEvents.slice(0, 5000)
                    : newEvents.concat(prev.slice(0, 5000 - newEvents.length)),
            )
        }
        
        // Flush simple states
        const updates = stateUpdateRef.current
        stateUpdateRef.current = {}
        
        if (Object.keys(updates).length > 0) {
            setScannerState(updates)
        }
        
        flushTimeout.current = null
    }, [setEvents, setScannerState])

    /** Acumula cambios del store del escáner; se aplican en lote cada 500ms. */
    const queueState = useCallback((updates: Partial<ScannerState>) => {
        stateUpdateRef.current = { ...stateUpdateRef.current, ...updates }
        if (!flushTimeout.current) flushTimeout.current = setTimeout(flushUpdates, 500)
    }, [flushUpdates])

    /**
     * Marca el inicio de un escaneo local. START no siempre llega (p. ej. si la
     * pestaña se abrió a mitad de escaneo), así que cualquier evento de progreso
     * con el escáner inactivo también abre una sesión nueva.
     */
    const beginLocalScan = useCallback((force = false) => {
        const pendingScanning = stateUpdateRef.current.isScanning
        const running = pendingScanning ?? useScannerStore.getState().isScanning
        if (running && !force) return
        queueState({
            isScanning: true,
            scanProgress: 0,
            currentScanningFile: "",
            statusMessage: "",
            pruneCount: 0,
            lastFinish: null,
            startedAt: Date.now(),
            finishedAt: null,
            filesCurrent: 0,
            filesTotal: 0,
            error: null,
        })
        if (!running) setEvents([])
    }, [queueState, setEvents])

    const handleWsMessage = useCallback((event: MessageEvent) => {
        let parsed: unknown
        try {
            if (typeof event.data !== "string") return
            parsed = JSON.parse(event.data)
        } catch {
            return
        }
        if (!isWebSocketMessage(parsed)) return

        const msg = parsed

        // Respeta los toggles de Sistema > Notificaciones para avisos flotantes.
        // La invalidación de queries/campana sigue siempre (sincroniza estado, no flota).
        const isToastMuted = (scannerOnly: boolean) => {
            const settings = queryClient.getQueryData<{
                notifications?: {
                    disableNotifications?: boolean
                    disableAutoScannerNotifications?: boolean
                }
            }>([API_ENDPOINTS.SETTINGS.GetSettings.key])
            const notif = settings?.notifications
            if (notif?.disableNotifications) return true
            if (scannerOnly && notif?.disableAutoScannerNotifications) return true
            return false
        }

        // Este provider envuelve al router: un payload con forma inesperada no debe
        // desmontar toda la app, solo descartarse.
        try {
            switch (msg.type) {
                case WSEvents.AUTO_SCAN_COMPLETED:
                case WSEvents.LIBRARY_WATCHER_FILE_ADDED:
                case WSEvents.LIBRARY_WATCHER_FILE_REMOVED:
                case WSEvents.REFRESHED_ANIME_COLLECTION:
                    debouncedInvalidateLibrary()
                    break
                    
                case WSEvents.LIBRARY_SCAN: {
                    const data = msg.payload as ScannerMessage
                    const evt: ScanEvent = {
                        ...data,
                        kind: data.status === "PROCESSING" ? "file" : "status",
                        timestamp: Date.now(),
                        id: safeId()
                    }
                    eventQueue.current.unshift(evt)

                    switch (data.status) {
                        case "START":
                            beginLocalScan(true)
                            break
                        case "PROCESSING":
                            beginLocalScan()
                            queueState({
                                isScanning: true,
                                currentScanningFile: data.file || "",
                                ...(data.total ? { filesCurrent: data.current ?? 0, filesTotal: data.total } : {}),
                            })
                            break
                        case "PRUNED":
                            queueState({ pruneCount: data.removed ?? 0 })
                            break
                        case "FINISH":
                            queueState({
                                isScanning: false,
                                scanProgress: 100,
                                lastFinish: evt,
                                finishedAt: Date.now(),
                            })
                            debouncedInvalidateLibrary()
                            break
                    }
                    break
                }

                case WSEvents.SCAN_PROGRESS: {
                    const pct = msg.payload as number
                    if (pct < 100) beginLocalScan()
                    queueState({ isScanning: true, scanProgress: pct })
                    break
                }

                case WSEvents.SCAN_PROGRESS_DETAILED: {
                    const payload = msg.payload
                    eventQueue.current.unshift({
                        status: "PROCESSING",
                        kind: "detail",
                        file: payload.message || "",
                        timestamp: Date.now(),
                        id: `detail-${safeId()}`
                    })
                    queueState({ isScanning: true })
                    break
                }

                case WSEvents.SCAN_STATUS: {
                    const statusStr = msg.payload as string
                    const done = isScanCompletedStatus(statusStr)
                    const message = translateScanStatus(statusStr)
                    eventQueue.current.unshift({
                        status: done ? "FINISH" : "PROCESSING",
                        kind: "status",
                        file: message,
                        timestamp: Date.now(),
                        id: `status-${safeId()}`
                    })

                    if (done) {
                        queueState({
                            isScanning: false,
                            scanProgress: 100,
                            statusMessage: message,
                            finishedAt: Date.now(),
                        })
                        debouncedInvalidateLibrary()
                    } else {
                        beginLocalScan()
                        queueState({ isScanning: true, statusMessage: message })
                    }
                    break
                }

                // Progreso en vivo del escaneo de Drive: se escribe directo en la query de
                // status para que cualquier vista suscripta lo pinte sin polling.
                case WSEvents.DRIVE_SCAN_PROGRESS: {
                    const progress = msg.payload
                    const running = progress.phase !== "done" && progress.phase !== "error"
                    queryClient.setQueryData<DriveStatusResponse>(DRIVE_STATUS_QUERY_KEY, (prev) =>
                        prev ? { ...prev, isScanning: running, progress } : prev
                    )
                    break
                }

                case WSEvents.DRIVE_SCAN_COMPLETED: {
                    queryClient.invalidateQueries({ queryKey: DRIVE_STATUS_QUERY_KEY })
                    queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.SETTINGS.GetSettings.key] })
                    debouncedInvalidateLibrary()
                    const payload = msg.payload
                    // Los escaneos automáticos son silenciosos (ocurren al arrancar y cada rato):
                    // el estado y los errores se ven en la tarjeta de Google Drive.
                    if (payload?.auto) break
                    if (payload?.error) {
                        if (!isToastMuted(true)) toast.error("Error al escanear Google Drive", { description: payload.error })
                    } else if (!isToastMuted(true)) {
                        const pruned = payload?.pruned ? ` · ${payload.pruned} eliminados` : ""
                        toast.success("Google Drive escaneado", { description: `${payload?.count ?? 0} episodios indexados${pruned}` })
                    }
                    break
                }

                case WSEvents.LIBRARY_UPDATED:
                    debouncedInvalidateLibrary()
                    break

                case WSEvents.NOTIFICATION_RECEIVED: {
                    const n = msg.payload
                    queryClient.invalidateQueries({
                        queryKey: [API_ENDPOINTS.NOTIFICATIONS.GetNotifications.key]
                    })
                    if (n?.title) {
                        const settings = queryClient.getQueryData<{
                            notifications?: {
                                disableNotifications?: boolean
                                disableAutoScannerNotifications?: boolean
                            }
                        }>([API_ENDPOINTS.SETTINGS.GetSettings.key])
                        const notif = settings?.notifications
                        if (notif?.disableNotifications) break
                        if (n?.type === "scanner" && notif?.disableAutoScannerNotifications) break
                        toast.info(n.title, { description: n.message })
                    }
                    break
                }

                case WSEvents.SCAN_ERROR: {
                    const message = typeof msg.payload === "string" ? msg.payload : "Error en el escaneo"
                    queueState({
                        isScanning: false,
                        currentScanningFile: message,
                        error: message,
                        finishedAt: Date.now(),
                    })
                    if (!isToastMuted(true)) toast.error(message)
                    break
                }

                case WSEvents.INVALIDATE_QUERIES: {
                    const payload = msg.payload as { queryKeys?: string[]; mediaId?: number | string } | null
                    const keys = payload?.queryKeys ?? []
                    if (keys.some((k) => k.toLowerCase().includes("skip"))) {
                        queryClient.invalidateQueries({
                            predicate: (q) =>
                                q.queryKey.some(
                                    (k) => typeof k === "string" && k.toLowerCase().includes("aniskip")
                                ),
                        })
                    } else if (payload?.mediaId !== undefined) {
                        debouncedInvalidateLibrary(payload.mediaId)
                    } else if (keys.length > 0 && keys.every((k) => k === API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key)) {
                        queryClient.invalidateQueries({ queryKey: [API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key] })
                    } else {
                        debouncedInvalidateLibrary()
                    }
                    break
                }

                case WSEvents.SETTINGS: {
                    queryClient.invalidateQueries({
                        queryKey: [API_ENDPOINTS.SETTINGS.GetSettings.key],
                    })
                    queryClient.invalidateQueries({
                        queryKey: [API_ENDPOINTS.STATUS.GetStatus.key],
                    })
                    break
                }

                case WSEvents.ERROR_TOAST: {
                    const message = typeof msg.payload === "string" ? msg.payload : "Error del servidor"
                    if (!isToastMuted(false)) toast.error(message)
                    break
                }

                case WSEvents.SUCCESS_TOAST: {
                    const message = typeof msg.payload === "string" ? msg.payload : ""
                    if (message && !isToastMuted(false)) toast.success(message)
                    break
                }

                case WSEvents.MEDIASHUTDOWN: {
                    const payload = msg.payload as string | null
                    if (typeof payload === "string" && payload && !isToastMuted(false)) {
                        toast.error(payload)
                    }
                    queryClient.invalidateQueries({
                        queryKey: [API_ENDPOINTS.ADMIN.GetTranscodeStats.key],
                    })
                    break
                }

                default:
                    break
            }
        } catch (err) {
            console.error("[ws] mensaje descartado:", msg.type, err)
        }
    }, [queryClient, debouncedInvalidateLibrary, queueState, beginLocalScan])

    const { sendJsonMessage, readyState } = useWebSocket(wsUrl, {
        protocols: getWebSocketProtocols(),
        shouldReconnect: () => true,
        reconnectAttempts: Infinity,
        reconnectInterval,
        share: true, // Allow multiple hooks to share this connection
        // WebsocketBridge despacha por onMessage sin leer lastJsonMessage: sin filtro,
        // react-use-websocket re-renderiza el puente en cada frame del socket.
        filter: () => false,
        onMessage: handleWsMessage,
        onOpen: () => {
        },
        onError: () => {
            // Silencioso: ERR_CONNECTION_REFUSED es esperado mientras el servidor arranca.
            // react-use-websocket ya maneja el reconectar automáticamente.
        },
    }, isBackendReady)

    useEffect(() => {
        return () => {
            if (flushTimeout.current) clearTimeout(flushTimeout.current)
            if (invalidationTimeout.current) clearTimeout(invalidationTimeout.current)
        }
    }, [])

    // Heartbeat loop activo solo mientras el socket está abierto
    useEffect(() => {
        if (readyState !== ReadyState.OPEN) return
        const interval = setInterval(() => {
            sendJsonMessage({ type: "ping", payload: { timestamp: Date.now() } })
        }, 25000)
        return () => {
            clearInterval(interval)
        }
    }, [readyState, sendJsonMessage])

    return null
})

export function WebsocketProvider({ children }: { children: React.ReactNode }) {
    return (
        <>
            <WebsocketBridge />
            {children}
        </>
    )
}
