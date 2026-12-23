import { act, fireEvent, render, screen } from '@testing-library/react'
import { LazyMotion, domAnimation, MotionConfig } from 'framer-motion'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), queue: vi.fn(), marathon: vi.fn(), persist: vi.fn(), closeQueue: vi.fn(), success: vi.fn(), error: vi.fn() }))
vi.mock("@/lib/server/persist-settings", () => ({ persistLibraryPatch: mocks.persist }))
vi.mock('@/api/hooks/anime_collection.hooks', () => ({
    useGetLibraryCollection: () => ({
        data: {
            lists: [{
                entries: [
                    { mediaId: 7, media: { format: 'TV', titleRomaji: 'Serie' }, libraryData: { mainFileCount: 1 } },
                    { mediaId: 9, media: { format: 'MOVIE', titleRomaji: 'Broly' }, libraryData: { mainFileCount: 1 } },
                ],
            }],
        },
    }),
}))
vi.mock('@/api/hooks/anime_entries.hooks', () => ({ fetchAnimeEntryLocalFiles: mocks.fetch }))
vi.mock('@/hooks/use-sound', () => ({ useSound: () => ({ playSound: vi.fn() }) }))
vi.mock('sonner', () => ({ toast: { success: mocks.success, error: mocks.error } }))
vi.mock('@/lib/stores/player-store', () => ({
    usePlayerStore: (select: (state: unknown) => unknown) => select({ setMarathonMode: mocks.marathon }),
}))
vi.mock('@/lib/stores/queue-store', () => ({
    useQueueStore: { setState: mocks.queue },
}))
vi.mock('@/lib/stores/ui-store', () => ({
    useUIStore: { getState: () => ({ setGlobalQueueOpen: mocks.closeQueue }) },
}))
import { RandomPlayButton } from './random-play-button'

async function setup() {
    const view = render(<LazyMotion features={domAnimation}><MotionConfig reducedMotion="always"><RandomPlayButton /></MotionConfig></LazyMotion>)
    act(() => window.dispatchEvent(new CustomEvent('open-random-picker')))
    await screen.findByRole('dialog')
    return view
}
function deferred() {
    let resolve!: (value: unknown[]) => void
    let reject!: (error: Error) => void
    const promise = new Promise<unknown[]>((yes, no) => { resolve = yes; reject = no })
    return { promise, resolve, reject }
}
const files = [{ path: 'test-only.mkv', metadata: { episode: 1 } }]

describe('Sorpréndeme: vigencia del lanzamiento', () => {
    beforeEach(() => vi.clearAllMocks())
    it.each(['Escape', 'Cerrar', 'velo', 'desmontar'])('descarta la respuesta después de %s', async (method) => {
        const pending = deferred()
        mocks.fetch.mockReturnValue(pending.promise)
        const view = await setup()
        const series = screen.getByRole('button', { name: /Series Empieza/ })
        fireEvent.click(series)
        expect(mocks.fetch).toHaveBeenCalledTimes(1)
        if (method === 'Escape') fireEvent.keyDown(window, { key: 'Escape' })
        else if (method === 'Cerrar') fireEvent.click(screen.getByRole('button', { name: 'Cerrar' }))
        else if (method === 'velo') {
            const backdrop = view.container.querySelector('.cursor-pointer.bg-black\\/65')
            if (!backdrop) throw new Error('No se encontró el velo del diálogo')
            fireEvent.click(backdrop)
        }
        else view.unmount()
        // AnimatePresence conserva temporalmente el botón durante la salida.
        fireEvent.click(series)
        expect(mocks.fetch).toHaveBeenCalledTimes(1)
        await act(async () => pending.resolve(files))
        expect(mocks.queue).not.toHaveBeenCalled()
        expect(mocks.marathon).not.toHaveBeenCalled()
        expect(mocks.persist).not.toHaveBeenCalled()
        expect(mocks.success).not.toHaveBeenCalled()
    })
    it('solo permite que la nueva apertura lance y no libera su pending al terminar la anterior', async () => {
        const old = deferred(), current = deferred()
        mocks.fetch.mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise)
        await setup()
        fireEvent.click(screen.getByRole('button', { name: /Series Empieza/ }))
        fireEvent.keyDown(window, { key: 'Escape' })
        act(() => window.dispatchEvent(new CustomEvent('open-random-picker')))
        const series = screen.getByRole('button', { name: /Series Empieza/ })
        fireEvent.click(series)
        await act(async () => old.resolve(files))
        expect(series).toBeDisabled()
        expect(mocks.queue).not.toHaveBeenCalled()
        await act(async () => current.resolve(files))
        expect(mocks.queue).toHaveBeenCalledTimes(1)
        expect(mocks.marathon).toHaveBeenCalledExactlyOnceWith(true)
        expect(mocks.persist).toHaveBeenCalledExactlyOnceWith({ marathonMode: true })
        expect(mocks.success).toHaveBeenCalledTimes(1)
    })
    it('silencia el error de una elección cancelada', async () => {
        const pending = deferred()
        mocks.fetch.mockReturnValue(pending.promise)
        await setup()
        fireEvent.click(screen.getByRole('button', { name: /Series Empieza/ }))
        fireEvent.keyDown(window, { key: 'Escape' })
        await act(async () => pending.reject(new Error('cancelada')))
        expect(mocks.error).not.toHaveBeenCalled()
    })
    it('declara rol dialog y aria-modal="true" para accesibilidad', async () => {
        await setup()
        const dialog = screen.getByRole('dialog')
        expect(dialog).toBeInTheDocument()
        expect(dialog).toHaveAttribute('aria-modal', 'true')
        expect(dialog).toHaveAttribute('aria-labelledby', 'random-play-dialog-title')
    })
    it('al elegir una película no activa ni persiste el modo maratón', async () => {
        mocks.fetch.mockResolvedValueOnce(files)
        await setup()
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: /Películas Reproduce/ }))
        })
        expect(mocks.queue).toHaveBeenCalledTimes(1)
        expect(mocks.marathon).not.toHaveBeenCalled()
        expect(mocks.persist).not.toHaveBeenCalled()
        expect(mocks.success).toHaveBeenCalledWith('Película al azar', expect.any(Object))
    })

    it('filtra archivos sin path antes de elegir el episodio inicial de serie', async () => {
        const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0.99)
        mocks.fetch.mockResolvedValueOnce([
            { path: 'valid-01.mkv', metadata: { episode: 1 } },
            { path: '', metadata: { episode: 2 } },
        ])
        await setup()
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: /Series Empieza/ }))
        })
        randomSpy.mockRestore()
        expect(mocks.queue).toHaveBeenCalledWith(expect.objectContaining({
            playlistQueue: [expect.objectContaining({ playableUrl: 'valid-01.mkv', episodeNumber: 1 })],
            currentQueueIndex: 0,
            activeQueuePlayItem: expect.objectContaining({ playableUrl: 'valid-01.mkv' }),
        }))
        expect(mocks.marathon).toHaveBeenCalledExactlyOnceWith(true)
    })

    it('solicita fullscreen síncronamente en el clic antes del await y tolera rechazo del navegador', async () => {
        const pending = deferred()
        mocks.fetch.mockReturnValueOnce(pending.promise)
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        const requestFs = vi.fn(() => Promise.reject(new Error('Fullscreen rejected')))
        Object.defineProperty(document.documentElement, 'requestFullscreen', {
            configurable: true,
            writable: true,
            value: requestFs,
        })

        try {
            await setup()
            fireEvent.click(screen.getByRole('button', { name: /Series Empieza/ }))

            // Debe invocarse síncronamente durante el gesto antes de que resuelva fetchAnimeEntryLocalFiles
            expect(requestFs).toHaveBeenCalledTimes(1)
            expect(mocks.queue).not.toHaveBeenCalled()

            await act(async () => pending.resolve(files))
            expect(requestFs).toHaveBeenCalledTimes(1)
            expect(mocks.queue).toHaveBeenCalledTimes(1)
        } finally {
            warnSpy.mockRestore()
            Reflect.deleteProperty(document.documentElement, 'requestFullscreen')
        }
    })
})
