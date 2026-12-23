import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { importBundleFromText } from "./share-bundles"

const mocks = vi.hoisted(() => ({
    request: vi.fn(),
}))

vi.mock("@/api/client/requests", () => ({
    buildApiQuery: mocks.request,
}))

beforeEach(() => {
    vi.clearAllMocks()
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("share-bundles", () => {
    it("envía paquetes drive-access al endpoint de acceso Drive", async () => {
        mocks.request.mockResolvedValue({
            imported: true,
            folderId: "folder-1",
            folderName: "Anime",
            requiresAuth: true,
            alreadyConnected: false,
            scanStarted: false,
        })

        const outcome = await importBundleFromText(JSON.stringify({
            schemaVersion: 1,
            kind: "drive-access",
            drive: { clientId: "cid", clientSecret: "sec", folderId: "folder-1" },
        }))

        expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({
            endpoint: "/api/v1/drive/import-share",
            method: "POST",
        }))
        expect(outcome.kind).toBe("drive-access")
        if (outcome.kind === "drive-access") {
            expect(outcome.result.requiresAuth).toBe(true)
        }
    })

    it("envía paquetes metadata-bundle al endpoint de importación de metadatos", async () => {
        mocks.request.mockResolvedValue({
            data: {
                media: 2,
                seasons: 3,
                episodes: 24,
                cacheEntries: 5,
                skipTimes: 10,
                fillers: 1,
                chronologyMomentTimes: 2,
                settingsUpdated: true,
            },
        })

        const outcome = await importBundleFromText(JSON.stringify({
            schemaVersion: 1,
            kind: "metadata-bundle",
            media: [],
        }))

        expect(mocks.request).toHaveBeenCalledWith(expect.objectContaining({
            endpoint: "/api/v1/metadata/import",
            method: "POST",
        }))
        expect(outcome.kind).toBe("metadata-bundle")
        if (outcome.kind === "metadata-bundle") {
            expect(outcome.result.episodes).toBe(24)
        }
    })

    it("rechaza archivos desconocidos o corruptos", async () => {
        await expect(importBundleFromText("no es json")).rejects.toThrow("JSON válido")
        await expect(importBundleFromText(JSON.stringify({ kind: "otro" }))).rejects.toThrow("paquete válido")
    })
})
