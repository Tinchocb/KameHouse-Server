import { getAuthorizationHeaders, setServerSession } from "@/api/client/auth"
import { buildApiQuery } from "@/api/client/requests"
import { getServerBaseUrl } from "@/api/client/server-url"
import { API_ENDPOINTS } from "@/api/generated/endpoints"

export interface DriveImportShareResult {
    imported: boolean
    folderId: string
    folderName: string
    requiresAuth: boolean
    alreadyConnected: boolean
    scanStarted: boolean
    folderAccessDenied?: boolean
    folderAccessError?: string
}

export interface MetadataImportResult {
    media: number
    seasons: number
    episodes: number
    cacheEntries: number
    skipTimes: number
    fillers: number
    chronologyMomentTimes: number
    settingsUpdated: boolean
}

export type ImportedBundleOutcome =
    | { kind: "drive-access"; result: DriveImportShareResult }
    | { kind: "metadata-bundle"; result: MetadataImportResult }

function unwrapApiData<T>(res: T | { data?: T } | undefined): T | undefined {
    if (!res) return undefined
    if (typeof res === "object" && "data" in res && res.data !== undefined) {
        return res.data
    }
    return res as T
}

async function downloadBundleFile(
    endpoint: string,
    defaultFilename: string,
    queryParams?: Record<string, string>,
): Promise<string> {
    const base = getServerBaseUrl() || (typeof window !== "undefined" ? window.location.origin : "http://localhost")
    const url = new URL(endpoint, base)
    if (queryParams) {
        for (const [k, v] of Object.entries(queryParams)) {
            url.searchParams.set(k, v)
        }
    }

    const res = await fetch(url.toString(), {
        method: "GET",
        headers: getAuthorizationHeaders(),
        credentials: "include",
    })
    if (res.status === 401) {
        setServerSession(null)
    }
    if (!res.ok) {
        let errMessage = `La exportación falló (${res.status})`
        try {
            const parsed = (await res.json()) as { error?: string; message?: string }
            if (parsed.error) errMessage = parsed.error
            else if (parsed.message) errMessage = parsed.message
        } catch {
            // Mantener mensaje por defecto si la respuesta no es JSON.
        }
        throw new Error(errMessage)
    }

    const blob = await res.blob()
    const disposition = res.headers.get("Content-Disposition") ?? ""
    const match = /filename="([^"]+)"/.exec(disposition)
    const fileName = match?.[1] ?? defaultFilename

    const objectUrl = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = objectUrl
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000)

    return fileName
}

export function downloadDriveAccessBundle(): Promise<string> {
    return downloadBundleFile(API_ENDPOINTS.DRIVE_SHARE.DriveExportShare.endpoint, "kamehouse-acceso.kamehouse")
}

export function downloadMetadataBundle(options?: { includeTmdbKey?: boolean }): Promise<string> {
    return downloadBundleFile(
        API_ENDPOINTS.METADATA_BUNDLE.ExportMetadataBundle.endpoint,
        "kamehouse-metadatos.kamehouse",
        options?.includeTmdbKey ? { includeTmdbKey: "true" } : undefined,
    )
}

export async function importBundleFromText(rawText: string): Promise<ImportedBundleOutcome> {
    let parsed: unknown
    try {
        parsed = JSON.parse(rawText)
    } catch {
        throw new Error("El archivo no tiene un formato JSON válido.")
    }

    if (!parsed || typeof parsed !== "object") {
        throw new Error("Este archivo no es un paquete válido de KameHouse.")
    }

    const record = parsed as Record<string, unknown>
    const kind = record.kind

    if (kind === "drive-access") {
        const res = await buildApiQuery<DriveImportShareResult | { data?: DriveImportShareResult }, Record<string, unknown>>({
            endpoint: API_ENDPOINTS.DRIVE_SHARE.DriveImportShare.endpoint,
            method: API_ENDPOINTS.DRIVE_SHARE.DriveImportShare.methods[0] as "POST",
            data: record,
        })
        const result = unwrapApiData(res)
        if (!result) {
            throw new Error("El servidor no confirmó la importación del acceso a Google Drive.")
        }
        return { kind: "drive-access", result }
    }

    if (kind === "metadata-bundle") {
        const res = await buildApiQuery<MetadataImportResult | { data?: MetadataImportResult }, Record<string, unknown>>({
            endpoint: API_ENDPOINTS.METADATA_BUNDLE.ImportMetadataBundle.endpoint,
            method: API_ENDPOINTS.METADATA_BUNDLE.ImportMetadataBundle.methods[0] as "POST",
            data: record,
        })
        const result = unwrapApiData(res)
        if (!result) {
            throw new Error("El servidor no confirmó la importación de los metadatos.")
        }
        return { kind: "metadata-bundle", result }
    }

    throw new Error("Este archivo no es un paquete válido de KameHouse.")
}

export async function importBundleFromFile(file: File): Promise<ImportedBundleOutcome> {
    const text = await file.text()
    return importBundleFromText(text)
}
