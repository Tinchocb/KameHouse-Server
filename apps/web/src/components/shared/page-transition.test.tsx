import { act, render, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PAGE_ENTERING_ATTR } from "./page-enter-signal"

const routerState = vi.hoisted(() => ({
    location: {
        pathname: "/home",
        search: {} as Record<string, unknown>,
    },
}))

const sharedMocks = vi.hoisted(() => ({
    destroy: vi.fn(),
    dismiss: vi.fn(),
    fly: vi.fn(() => null),
    land: vi.fn(),
    liftSharedPoster: vi.fn(),
}))

vi.mock("@tanstack/react-router", () => ({
    useRouterState: ({ select }: { select: (state: typeof routerState) => unknown }) => select(routerState),
}))

vi.mock("./shared-element", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./shared-element")>()
    return {
        ...actual,
        liftSharedPoster: sharedMocks.liftSharedPoster,
    }
})

import { PageTransition } from "./page-transition"

interface FakeAnimation {
    cancel: ReturnType<typeof vi.fn>
    addEventListener: ReturnType<typeof vi.fn>
    effect: { getComputedTiming: () => { progress: number } }
}

function createFakeAnimation(): FakeAnimation {
    return {
        cancel: vi.fn(),
        addEventListener: vi.fn(),
        effect: { getComputedTiming: () => ({ progress: 0.5 }) },
    }
}

describe("PageTransition · guard de reproductor activo", () => {
    let animations: FakeAnimation[]
    let animateMock: ReturnType<typeof vi.fn>
    let originalAnimate: typeof HTMLElement.prototype.animate | undefined

    beforeEach(() => {
        routerState.location = { pathname: "/home", search: {} }
        animations = []
        animateMock = vi.fn(() => {
            const anim = createFakeAnimation()
            animations.push(anim)
            return anim as unknown as Animation
        })
        originalAnimate = HTMLElement.prototype.animate
        HTMLElement.prototype.animate = animateMock as unknown as typeof HTMLElement.prototype.animate

        sharedMocks.destroy.mockReset()
        sharedMocks.dismiss.mockReset()
        sharedMocks.fly.mockReset().mockReturnValue(null)
        sharedMocks.land.mockReset()
        sharedMocks.liftSharedPoster.mockReset().mockImplementation(() => ({
            origin: { left: 0, top: 0, width: 100, height: 150 },
            fly: sharedMocks.fly,
            land: sharedMocks.land,
            dismiss: sharedMocks.dismiss,
            destroy: sharedMocks.destroy,
        }))

        vi.stubGlobal("matchMedia", (query: string) => ({
            matches: false,
            media: query,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            addListener: vi.fn(),
            removeListener: vi.fn(),
            onchange: null,
            dispatchEvent: vi.fn(),
        }))
    })

    afterEach(() => {
        if (originalAnimate) HTMLElement.prototype.animate = originalAnimate
        else delete (HTMLElement.prototype as { animate?: unknown }).animate
        document.body.innerHTML = ""
        vi.unstubAllGlobals()
    })

    it("ejecuta la transición WAAPI cuando no hay reproductor activo montado", async () => {
        const { rerender } = render(
            <PageTransition>
                <div key="home">Inicio</div>
            </PageTransition>
        )

        routerState.location = { pathname: "/series", search: {} }
        rerender(
            <PageTransition>
                <div key="home">Inicio</div>
            </PageTransition>
        )
        expect(animateMock).toHaveBeenCalledTimes(1)

        rerender(
            <PageTransition>
                <div key="series">Series</div>
            </PageTransition>
        )
        await waitFor(() => expect(animateMock).toHaveBeenCalledTimes(2))
    })

    it("omite exit, entrada WAAPI y ghost cuando ya hay [data-video-stage=\"true\"] montado", async () => {
        const stage = document.createElement("div")
        stage.setAttribute("data-video-stage", "true")
        document.body.appendChild(stage)

        routerState.location = { pathname: "/movies", search: {} }
        const { container, rerender } = render(
            <PageTransition>
                <div key="movies">Películas</div>
            </PageTransition>
        )

        routerState.location = { pathname: "/movies/42", search: {} }
        rerender(
            <PageTransition>
                <div key="movies">Películas</div>
            </PageTransition>
        )
        rerender(
            <PageTransition>
                <div key="movie-detail">Ficha</div>
            </PageTransition>
        )

        await act(async () => {
            await Promise.resolve()
        })

        expect(animateMock).not.toHaveBeenCalled()
        expect(sharedMocks.liftSharedPoster).not.toHaveBeenCalled()
        expect(container.firstElementChild?.hasAttribute(PAGE_ENTERING_ATTR)).toBe(false)
    })

    it("cancela la salida WAAPI y destruye cualquier ghost si [data-video-stage=\"true\"] monta antes de la entrada", async () => {
        routerState.location = { pathname: "/movies", search: {} }
        const { container, rerender } = render(
            <PageTransition>
                <div key="movies">Películas</div>
            </PageTransition>
        )

        routerState.location = { pathname: "/movies/42", search: {} }
        rerender(
            <PageTransition>
                <div key="movies">Películas</div>
            </PageTransition>
        )

        expect(animateMock).toHaveBeenCalledTimes(1)
        expect(sharedMocks.liftSharedPoster).toHaveBeenCalledWith("movies:42")

        const stage = document.createElement("div")
        stage.setAttribute("data-video-stage", "true")
        document.body.appendChild(stage)

        rerender(
            <PageTransition>
                <div key="movie-detail">Ficha</div>
            </PageTransition>
        )

        await waitFor(() => expect(sharedMocks.destroy).toHaveBeenCalledTimes(1))
        expect(animations[0].cancel).toHaveBeenCalledTimes(1)
        expect(animateMock).toHaveBeenCalledTimes(1)
        expect(container.firstElementChild?.hasAttribute(PAGE_ENTERING_ATTR)).toBe(false)
    })
})
