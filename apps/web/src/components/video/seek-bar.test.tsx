import { describe, it, expect, vi } from "vitest"
import { render, screen, fireEvent, act } from "@testing-library/react"
import { SeekBar } from "./seek-bar"

describe("SeekBar component", () => {
    const defaultProps = {
        duration: 1420,
        progressBarRef: { current: null },
        thumbRef: { current: null },
        progressInputRef: { current: null },
        handleSeek: vi.fn(),
        handleSeekStart: vi.fn(),
        handleSeekEnd: vi.fn(),
        chapters: [
            { startTime: 120, endTime: 240, name: "Opening" },
            { startTime: 600, endTime: 900, name: "Escena Principal" },
        ],
        skipTimesOp: { startTime: 120, endTime: 210, source: "aniskip" },
        skipTimesEd: { startTime: 1300, endTime: 1390, source: "aniskip" },
    }

    it("renders timeline input with proper accessible attributes", () => {
        render(<SeekBar {...defaultProps} />)
        const slider = screen.getByRole("slider", { name: /línea de tiempo/i })
        expect(slider).toBeInTheDocument()
        expect(slider).toHaveAttribute("min", "0")
        expect(slider).toHaveAttribute("max", "1420")
        expect(slider).toHaveAttribute("aria-valuetext", "00:00 de 23:40")
    })

    it("triggers handleSeek on range change", () => {
        const handleSeek = vi.fn()
        render(<SeekBar {...defaultProps} handleSeek={handleSeek} />)
        const slider = screen.getByRole("slider", { name: /línea de tiempo/i })
        fireEvent.change(slider, { target: { value: "300" } })
        expect(handleSeek).toHaveBeenCalled()
    })

    it("renders chapter ticks and skip segment markers", () => {
        const { container } = render(<SeekBar {...defaultProps} />)
        // Chapter ticks are rendered as absolute dividers
        expect(container.querySelectorAll("[data-marker=chapter]").length).toBe(2)
        // Skip markers (OP and ED)
        expect(container.querySelector("[data-marker=op]")).toBeInTheDocument()
        expect(container.querySelector("[data-marker=ed]")).toBeInTheDocument()
    })

    it("paints adjacent next-episode preview as part of ED marker and standalone previews separately", () => {
        const { container } = render(
            <SeekBar
                {...defaultProps}
                chapters={[
                    ...defaultProps.chapters,
                    { startTime: 1390, endTime: 1410, name: "Adelanto" },
                ]}
            />
        )
        const edMarker = container.querySelector("[data-marker=ed]") as HTMLElement
        expect(edMarker).toBeInTheDocument()
        expect(edMarker.style.width).toBe(`${((1410 - 1300) / 1420) * 100}%`)
        expect(container.querySelector("[data-marker=preview]")).toBeNull()

        const { container: standaloneContainer } = render(
            <SeekBar
                {...defaultProps}
                skipTimesEd={undefined}
                chapters={[
                    { startTime: 1390, endTime: 1410, name: "Next episode preview" },
                ]}
            />
        )
        expect(standaloneContainer.querySelector("[data-marker=preview]")).toBeInTheDocument()
    })

    it("does not draw corrupt or out-of-bounds skip markers", () => {
        const { container } = render(<SeekBar {...defaultProps} skipTimesOp={{ startTime: 90, endTime: 1390 }} skipTimesEd={{ startTime: 1300, endTime: 2000 }} />)
        expect(container.querySelector("[data-marker=op]")).toBeNull()
        expect(container.querySelector("[data-marker=ed]")).toBeNull()
        expect(screen.getByRole("slider", { name: /línea de tiempo/i })).toBeEnabled()
    })

    it("handles zero duration gracefully", () => {
        render(<SeekBar {...defaultProps} duration={0} chapters={[]} skipTimesOp={undefined} skipTimesEd={undefined} />)
        const slider = screen.getByRole("slider", { name: /línea de tiempo/i })
        expect(slider).toHaveAttribute("aria-valuetext", "0:00")
    })

    it("solo las teclas de navegación inician y terminan el seek", () => {
        const handleSeekStart = vi.fn()
        const handleSeekEnd = vi.fn()
        render(<SeekBar {...defaultProps} handleSeekStart={handleSeekStart} handleSeekEnd={handleSeekEnd} />)
        const slider = screen.getByRole("slider", { name: /línea de tiempo/i })

        fireEvent.keyDown(slider, { key: "Tab" })
        fireEvent.keyUp(slider, { key: " " })
        expect(handleSeekStart).not.toHaveBeenCalled()
        expect(handleSeekEnd).not.toHaveBeenCalled()

        fireEvent.keyDown(slider, { key: "ArrowRight" })
        fireEvent.keyUp(slider, { key: "ArrowRight" })
        expect(handleSeekStart).toHaveBeenCalledTimes(1)
        expect(handleSeekEnd).toHaveBeenCalledTimes(1)
    })

    it("suelta el foco al terminar un seek con el mouse", () => {
        render(<SeekBar {...defaultProps} />)
        const slider = screen.getByRole("slider", { name: /línea de tiempo/i })
        slider.focus()
        expect(slider).toHaveFocus()
        fireEvent.mouseUp(slider)
        expect(slider).not.toHaveFocus()
    })

    it("ajusta el marcador OP a 00:00 cuando empieza en <=6s sin capítulo previo y respeta cold opens", () => {
        const { container, rerender } = render(
            <SeekBar
                {...defaultProps}
                chapters={[]}
                skipTimesOp={{ startTime: 5, endTime: 95, source: "aniskip" }}
                skipTimesEd={{ startTime: 1330, endTime: 1420, source: "aniskip" }}
            />
        )
        const opMarker = container.querySelector("[data-marker=op]") as HTMLElement
        expect(opMarker.style.left).toBe("0%")
        expect(opMarker.style.width).toBe(`${(95 / 1420) * 100}%`)

        const edMarker = container.querySelector("[data-marker=ed]") as HTMLElement
        expect(edMarker.style.width).toBe(`${((1420 - 1330) / 1420) * 100}%`)

        rerender(
            <SeekBar
                {...defaultProps}
                chapters={[{ startTime: 0, endTime: 4.5, name: "Escena inicial" }]}
                skipTimesOp={{ startTime: 5, endTime: 95, source: "aniskip" }}
            />
        )
        const opColdOpen = container.querySelector("[data-marker=op]") as HTMLElement
        expect(opColdOpen.style.left).toBe(`${(5 / 1420) * 100}%`)
    })

    it("fusiona OP y resumen contiguos/solapados en un solo marcador OP unificado y tolera redondeo menor en ED", () => {
        const { container } = render(
            <SeekBar
                {...defaultProps}
                duration={1420}
                chapters={[]}
                skipTimesOp={{ startTime: 0, endTime: 90, source: "aniskip" }}
                skipTimesRecap={{ startTime: 88, endTime: 150, source: "subtitle" }}
                skipTimesEd={{ startTime: 1330, endTime: 1420.5, source: "aniskip" }}
                skipTimesPreview={{ startTime: 1390, endTime: 1418, source: "subtitle" }}
            />
        )
        const opMarker = container.querySelector("[data-marker=op]") as HTMLElement
        expect(opMarker).toBeInTheDocument()
        expect(opMarker.style.left).toBe("0%")
        expect(opMarker.style.width).toBe(`${(150 / 1420) * 100}%`)
        expect(container.querySelector("[data-marker=recap]")).toBeNull()

        const edMarker = container.querySelector("[data-marker=ed]") as HTMLElement
        expect(edMarker).toBeInTheDocument()
        expect(edMarker.style.width).toBe(`${((1420 - 1330) / 1420) * 100}%`)
    })

    it("unifica OP y resumen con hueco de 12s (OP->Recap y Recap->OP) y etiqueta 'Intro y resumen' al pasar el cursor", () => {
        const rafCallbacks: FrameRequestCallback[] = []
        const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
            rafCallbacks.push(cb)
            return rafCallbacks.length
        })
        try {
            const { container, rerender } = render(
                <SeekBar
                    {...defaultProps}
                    duration={1420}
                    chapters={[]}
                    skipTimesOp={{ startTime: 0, endTime: 90, source: "aniskip" }}
                    skipTimesRecap={{ startTime: 102, endTime: 150, source: "subtitle" }}
                />
            )
            const opMerged = container.querySelector("[data-marker=op]") as HTMLElement
            expect(opMerged).toBeInTheDocument()
            expect(opMerged.style.left).toBe("0%")
            expect(opMerged.style.width).toBe(`${(150 / 1420) * 100}%`)
            expect(container.querySelector("[data-marker=recap]")).toBeNull()

            const hitArea = container.querySelector(".player-seek-hit-area") as HTMLElement
            vi.spyOn(hitArea, "getBoundingClientRect").mockReturnValue({
                left: 0, width: 1420, top: 0, right: 1420, bottom: 44, height: 44, x: 0, y: 0, toJSON: () => ({}),
            })
            fireEvent.mouseMove(hitArea, { clientX: 95 }) // dentro del hueco de 12s entre OP y resumen
            act(() => {
                rafCallbacks.forEach((cb) => cb(0))
            })
            expect(screen.getByText("Intro y resumen")).toBeInTheDocument()

            // Recap -> hueco 10s -> OP también se fusiona en una sola barra continua
            rerender(
                <SeekBar
                    {...defaultProps}
                    duration={1420}
                    chapters={[]}
                    skipTimesRecap={{ startTime: 0, endTime: 40, source: "chapters" }}
                    skipTimesOp={{ startTime: 50, endTime: 140, source: "aniskip" }}
                />
            )
            const recapThenOp = container.querySelector("[data-marker=op]") as HTMLElement
            expect(recapThenOp).toBeInTheDocument()
            expect(recapThenOp.style.left).toBe("0%")
            expect(recapThenOp.style.width).toBe(`${(140 / 1420) * 100}%`)
            expect(container.querySelector("[data-marker=recap]")).toBeNull()
        } finally {
            rafSpy.mockRestore()
        }
    })

    it("mantiene separados OP y resumen con hueco de 30s o capítulo intermedio, y suprime OP heurístico cuando hay resumen real", () => {
        const { container, rerender } = render(
            <SeekBar
                {...defaultProps}
                duration={1420}
                chapters={[]}
                skipTimesOp={{ startTime: 0, endTime: 90, source: "aniskip" }}
                skipTimesRecap={{ startTime: 120, endTime: 150, source: "subtitle" }}
            />
        )
        const opSep = container.querySelector("[data-marker=op]") as HTMLElement
        const recapSep = container.querySelector("[data-marker=recap]") as HTMLElement
        expect(opSep.style.width).toBe(`${(90 / 1420) * 100}%`)
        expect(recapSep.style.left).toBe(`${(120 / 1420) * 100}%`)
        expect(recapSep.style.width).toBe(`${(30 / 1420) * 100}%`)

        // Capítulo narrativo entre OP y Recap aunque el hueco sea <= 15s
        rerender(
            <SeekBar
                {...defaultProps}
                duration={1420}
                chapters={[{ startTime: 90, endTime: 100, name: "Escena" }]}
                skipTimesOp={{ startTime: 0, endTime: 90, source: "aniskip" }}
                skipTimesRecap={{ startTime: 100, endTime: 150, source: "subtitle" }}
            />
        )
        expect(container.querySelector("[data-marker=op]")).toBeInTheDocument()
        expect(container.querySelector("[data-marker=recap]")).toBeInTheDocument()

        // OP heurístico + resumen real -> solo muestra el resumen real
        rerender(
            <SeekBar
                {...defaultProps}
                duration={1420}
                chapters={[]}
                skipTimesOp={{ startTime: 0, endTime: 85, source: "heuristic" }}
                skipTimesRecap={{ startTime: 100, endTime: 150, source: "subtitle" }}
            />
        )
        expect(container.querySelector("[data-marker=op]")).toBeNull()
        const onlyRecap = container.querySelector("[data-marker=recap]") as HTMLElement
        expect(onlyRecap.style.left).toBe(`${(100 / 1420) * 100}%`)
        expect(onlyRecap.style.width).toBe(`${(50 / 1420) * 100}%`)
    })
})
