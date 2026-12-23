import { authorizeResourceUrl } from "@/api/client/auth"
import { getServerBaseUrl } from "@/api/client/server-url"
import { isDrivePath } from "./drive-subtitles"

const DRIVE_PLAY_PATH = "/api/v1/drive/play"

/** Extrae el `fileId` de una ruta `gdrive://<fileId>/<nombre>`. */
export function parseDriveFileId(drivePath: string | undefined | null): string | null {
    if (!drivePath || !isDrivePath(drivePath)) return null
    const clean = drivePath.slice("gdrive://".length)
    const slashIdx = clean.indexOf("/")
    const fileId = (slashIdx >= 0 ? clean.slice(0, slashIdx) : clean).trim()
    return fileId || null
}

function resolveHttpBase(serverBaseUrl?: string, origin?: string): string {
    const candidate = (serverBaseUrl ?? getServerBaseUrl()).trim()
    if (/^https?:\/\//i.test(candidate)) {
        return candidate.replace(/\/+$/, "")
    }
    const fallback = (origin ?? (typeof window !== "undefined" ? window.location.origin : "")).trim()
    if (/^https?:\/\//i.test(fallback)) {
        return fallback.replace(/\/+$/, "")
    }
    return ""
}

export interface ResolveMpvPlayTargetOptions {
    /** Ruta de la biblioteca (`E:\...`, `/...` o `gdrive://<fileId>/...`). */
    streamUrl?: string | null
    /** URL devuelta por `MediaContainer.streamUrl` (puede ser `/api/v1/drive/play?...` o HLS `master.m3u8`). */
    containerStreamUrl?: string | null
    /** Override para tests (por defecto `getServerBaseUrl()`). */
    serverBaseUrl?: string
    /** Override para tests (por defecto `window.location.origin`). */
    origin?: string
    /** Override para tests (por defecto `authorizeResourceUrl`). */
    authorizeUrl?: (raw: string) => string
}

/**
 * Resuelve el destino que puede abrir `mpv`:
 * - Archivos locales: se pasa la ruta física tal cual.
 * - Google Drive (`gdrive://...`): se resuelve a la URL HTTP absoluta del proxy local
 *   `/api/v1/drive/play?fileId=...` (siempre Direct Play original, incluso cuando el
 *   reproductor web había caído en HLS por audio AC-3/E-AC-3/DTS).
 */
export function resolveMpvPlayTarget({
    streamUrl,
    containerStreamUrl,
    serverBaseUrl,
    origin,
    authorizeUrl = authorizeResourceUrl,
}: ResolveMpvPlayTargetOptions): string | undefined {
    if (!streamUrl) return undefined
    if (!isDrivePath(streamUrl)) return streamUrl

    const fileId = parseDriveFileId(streamUrl)
    if (!fileId) return undefined

    const base = resolveHttpBase(serverBaseUrl, origin)
    if (!base) return undefined

    let targetPath = `${DRIVE_PLAY_PATH}?fileId=${encodeURIComponent(fileId)}`
    if (containerStreamUrl) {
        try {
            const parsed = new URL(containerStreamUrl, base)
            if (parsed.pathname === DRIVE_PLAY_PATH) {
                targetPath = `${parsed.pathname}${parsed.search}`
            } else {
                // Aunque el container haya caído a HLS (master.m3u8), conservar el token HMAC
                // firmado por el servidor si existía para autenticar `/api/v1/drive/play`.
                const token = parsed.searchParams.get("token")
                if (token) {
                    targetPath += `&token=${encodeURIComponent(token)}`
                }
            }
        } catch {
            // URL malformada en el container: seguimos con `/api/v1/drive/play?fileId=...`.
        }
    }

    const authorized = authorizeUrl(targetPath)
    try {
        return new URL(authorized, base).toString()
    } catch {
        return `${base}${targetPath}`
    }
}

/**
 * Convierte el índice de pista de audio del reproductor (0-based en `MediaInfo.audios`)
 * al `--aid` 1-based de `mpv`. Devuelve `undefined` si la lista no está cargada o el
 * índice no existe, dejando a `mpv` elegir su pista por defecto sin riesgo de silencio.
 */
export function resolveMpvAudioTrackIndex(
    audios: ReadonlyArray<{ index: number }> | undefined,
    activeAudioIndex: number | undefined,
): number | undefined {
    if (!audios || audios.length === 0 || activeAudioIndex == null || activeAudioIndex < 0) {
        return undefined
    }
    const pos = audios.findIndex((track) => track.index === activeAudioIndex)
    return pos >= 0 ? pos + 1 : undefined
}
