import { act, renderHook } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
    __resetMinimalistThemeForTests,
    isMinimalistThemeReady,
    loadMinimalistTheme,
    useMinimalistThemeReady,
} from "./load-minimalist-theme"

describe("load-minimalist-theme", () => {
    afterEach(() => __resetMinimalistThemeForTests())

    it("deduplica descargas concurrentes y posteriores y notifica a useMinimalistThemeReady", async () => {
        const importer = vi.fn(async () => ({}))
        __resetMinimalistThemeForTests(importer)

        const { result } = renderHook(() => useMinimalistThemeReady())
        expect(isMinimalistThemeReady()).toBe(false)
        expect(result.current).toBe(false)

        await act(async () => {
            await Promise.all([loadMinimalistTheme(), loadMinimalistTheme()])
        })
        expect(importer).toHaveBeenCalledTimes(1)
        expect(isMinimalistThemeReady()).toBe(true)
        expect(result.current).toBe(true)

        await act(async () => {
            await loadMinimalistTheme()
        })
        expect(importer).toHaveBeenCalledTimes(1)
    })

    it("reintenta una vez si la descarga falla y marca listo al recuperarse", async () => {
        const importer = vi.fn()
            .mockRejectedValueOnce(new Error("red"))
            .mockResolvedValueOnce({})
        __resetMinimalistThemeForTests(importer)

        const { result } = renderHook(() => useMinimalistThemeReady())
        await act(async () => {
            await expect(loadMinimalistTheme()).resolves.toBeUndefined()
        })
        expect(importer).toHaveBeenCalledTimes(2)
        expect(isMinimalistThemeReady()).toBe(true)
        expect(result.current).toBe(true)
    })

    it("si falla dos veces no marca listo y permite reintentar más tarde", async () => {
        const importer = vi.fn()
            .mockRejectedValueOnce(new Error("red-1"))
            .mockRejectedValueOnce(new Error("red-2"))
            .mockResolvedValueOnce({})
        __resetMinimalistThemeForTests(importer)

        const { result } = renderHook(() => useMinimalistThemeReady())
        await act(async () => {
            await expect(loadMinimalistTheme()).rejects.toThrow("red-2")
        })
        expect(importer).toHaveBeenCalledTimes(2)
        expect(isMinimalistThemeReady()).toBe(false)
        expect(result.current).toBe(false)

        await act(async () => {
            await expect(loadMinimalistTheme()).resolves.toBeUndefined()
        })
        expect(importer).toHaveBeenCalledTimes(3)
        expect(isMinimalistThemeReady()).toBe(true)
        expect(result.current).toBe(true)
    })

    it("aísla una promesa en vuelo si se resetea antes de resolverse", async () => {
        let resolveStale!: () => void
        const staleImporter = vi.fn(() => new Promise<void>((resolve) => {
            resolveStale = resolve
        }))
        __resetMinimalistThemeForTests(staleImporter)

        const pending = loadMinimalistTheme()
        __resetMinimalistThemeForTests(vi.fn(async () => ({})))

        await act(async () => {
            resolveStale()
            await pending
        })
        expect(isMinimalistThemeReady()).toBe(false)
    })
})
