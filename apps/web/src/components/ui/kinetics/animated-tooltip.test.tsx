import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AnimatedTooltip, computeTooltipPosition } from "./animated-tooltip"

describe("AnimatedTooltip · puntero y táctil (A-10)", () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it("hover y foco no dejan un temporizador huérfano al abandonar el control", () => {
        render(<AnimatedTooltip content="Ayuda"><button>Control</button></AnimatedTooltip>)
        const button = screen.getByRole("button")
        const wrapper = button.parentElement as HTMLElement
        fireEvent.pointerEnter(wrapper, { pointerType: "mouse" })
        act(() => { vi.advanceTimersByTime(30); button.focus() })
        fireEvent.pointerLeave(wrapper, { pointerType: "mouse" })
        act(() => button.blur())
        act(() => vi.advanceTimersByTime(300))
        expect(screen.queryByRole("tooltip")).toBeNull()
    })

    it("mantiene la ayuda mientras el botón conserva foco y Escape la cierra", () => {
        render(<AnimatedTooltip content="Ayuda"><button aria-describedby="existing">Control</button></AnimatedTooltip>)
        const button = screen.getByRole("button")
        act(() => button.focus())
        act(() => vi.advanceTimersByTime(200))
        const tooltip = screen.getByRole("tooltip")
        expect(button.getAttribute("aria-describedby")).toBe(`existing ${tooltip.id}`)
        fireEvent.pointerLeave(button.parentElement as HTMLElement, { pointerType: "mouse" })
        expect(screen.getByRole("tooltip")).toBeInTheDocument()
        fireEvent.keyDown(button, { key: "Escape" })
        expect(screen.queryByRole("tooltip")).toBeNull()
        expect(button).toHaveAttribute("aria-describedby", "existing")
    })

    it("recupera la ayuda por teclado después de una interacción touch", () => {
        render(<AnimatedTooltip content="Ayuda"><button>Control</button></AnimatedTooltip>)
        const button = screen.getByRole("button")
        fireEvent.pointerDown(button, { pointerType: "touch" })
        act(() => { button.focus(); button.blur() })
        fireEvent.keyDown(document.body, { key: "Tab" })
        act(() => button.focus())
        act(() => vi.advanceTimersByTime(200))
        expect(screen.getByRole("tooltip")).toHaveTextContent("Ayuda")
    })

    it("el ratón abre el tooltip tras el retardo", () => {
        render(
            <AnimatedTooltip content="Reproducir">
                <button type="button">Play</button>
            </AnimatedTooltip>,
        )
        const wrapper = screen.getByRole("button").parentElement as HTMLElement
        fireEvent.pointerEnter(wrapper, { pointerType: "mouse" })
        act(() => {
            vi.advanceTimersByTime(200)
        })
        expect(screen.queryByText("Reproducir")).not.toBeNull()
    })

    it("un toque no abre el tooltip, ni por el puntero ni por el foco que deja el toque", () => {
        render(
            <AnimatedTooltip content="Reproducir">
                <button type="button">Play</button>
            </AnimatedTooltip>,
        )
        const btn = screen.getByRole("button")
        const wrapper = btn.parentElement as HTMLElement
        fireEvent.pointerDown(btn, { pointerType: "touch" })
        fireEvent.pointerEnter(wrapper, { pointerType: "touch" })
        act(() => {
            btn.focus()
        })
        act(() => {
            vi.advanceTimersByTime(300)
        })
        expect(screen.queryByText("Reproducir")).toBeNull()
    })

    it("el foco por teclado sí lo abre", () => {
        render(
            <AnimatedTooltip content="Reproducir">
                <button type="button">Play</button>
            </AnimatedTooltip>,
        )
        const btn = screen.getByRole("button")
        act(() => {
            btn.focus()
        })
        act(() => {
            vi.advanceTimersByTime(200)
        })
        expect(screen.queryByText("Reproducir")).not.toBeNull()
    })
})

describe("AnimatedTooltip · límites de pantalla", () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it("desplaza hacia la izquierda un tooltip en el borde derecho (ej. Cerrar o Pantalla completa)", () => {
        const result = computeTooltipPosition(
            "top",
            { left: 1204, right: 1244, top: 660, bottom: 700, width: 40, height: 40 },
            { width: 200, height: 28 },
            { width: 1280, height: 720 },
        )
        expect(result.side).toBe("top")
        // Centro del botón = 1224; idealRight = 1324; maxRight = 1268 -> shiftX = -56
        expect(result.shiftX).toBe(-56)
        expect(result.shiftY).toBe(0)
    })

    it("desplaza hacia la derecha un tooltip en el borde izquierdo (ej. Reproducir)", () => {
        const result = computeTooltipPosition(
            "top",
            { left: 20, right: 60, top: 660, bottom: 700, width: 40, height: 40 },
            { width: 150, height: 28 },
            { width: 1280, height: 720 },
        )
        expect(result.side).toBe("top")
        // Centro del botón = 40; idealLeft = -35; minLeft = 12 -> shiftX = +47
        expect(result.shiftX).toBe(47)
        expect(result.shiftY).toBe(0)
    })

    it("mantiene centrado el tooltip cuando hay espacio suficiente a ambos lados", () => {
        const result = computeTooltipPosition(
            "top",
            { left: 600, right: 640, top: 660, bottom: 700, width: 40, height: 40 },
            { width: 160, height: 28 },
            { width: 1280, height: 720 },
        )
        expect(result).toEqual({ side: "top", shiftX: 0, shiftY: 0 })
    })

    it("invierte el lado vertical cuando no entra arriba o abajo", () => {
        const flippedToBottom = computeTooltipPosition(
            "top",
            { left: 600, right: 640, top: 8, bottom: 48, width: 40, height: 40 },
            { width: 160, height: 28 },
            { width: 1280, height: 720 },
        )
        expect(flippedToBottom.side).toBe("bottom")

        const flippedToTop = computeTooltipPosition(
            "bottom",
            { left: 600, right: 640, top: 670, bottom: 710, width: 40, height: 40 },
            { width: 160, height: 28 },
            { width: 1280, height: 720 },
        )
        expect(flippedToTop.side).toBe("top")
    })

    it("aplica el desplazamiento en el posicionador estático y recalcula si cambia el texto", () => {
        const cwSpy = vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1280)
        const chSpy = vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(720)

        let tooltipWidth = 160
        const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
            if (this.getAttribute("role") === "group") {
                return { left: 1204, right: 1244, top: 660, bottom: 700, width: 40, height: 40, x: 1204, y: 660, toJSON() {} } as DOMRect
            }
            return { left: 1144, right: 1144 + tooltipWidth, top: 622, bottom: 650, width: tooltipWidth, height: 28, x: 1144, y: 622, toJSON() {} } as DOMRect
        })

        try {
            const view = render(
                <AnimatedTooltip side="top" content="Pantalla completa [F]">
                    <button type="button">Fullscreen</button>
                </AnimatedTooltip>,
            )

            const wrapper = screen.getByRole("button").parentElement as HTMLElement
            fireEvent.pointerEnter(wrapper, { pointerType: "mouse" })
            act(() => { vi.advanceTimersByTime(150) })

            const tooltip = screen.getByRole("tooltip")
            const positioner = tooltip.parentElement as HTMLElement
            expect(positioner).toHaveClass("-translate-x-1/2")
            // Centro = 1224; idealRight = 1304; maxRight = 1268 -> shiftX = -36px
            expect(positioner.style.left).toBe("calc(50% + -36px)")

            // Simular cambio de texto al activar pantalla completa mientras el cursor sigue encima
            tooltipWidth = 200
            view.rerender(
                <AnimatedTooltip side="top" content="Salir de pantalla completa [F]">
                    <button type="button">Fullscreen</button>
                </AnimatedTooltip>,
            )
            expect(positioner.style.left).toBe("calc(50% + -56px)")
        } finally {
            rectSpy.mockRestore()
            cwSpy.mockRestore()
            chSpy.mockRestore()
        }
    })
})
