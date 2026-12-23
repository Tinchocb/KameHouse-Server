import { act, fireEvent, render, screen } from "@testing-library/react"
import { LazyMotion, domMax } from "framer-motion"
import { describe, expect, it, vi } from "vitest"
import { TimelineVolumeCard } from "./TimelineVolumeCard"
import { SPAN_VOLUMES } from "./data/spansToVolumes"

vi.mock("./EpisodeThumbnailImg", () => ({ EpisodeThumbnailImg: () => <span /> }))

describe("tarjeta compacta de cronología", () => {
    it("selección y play son botones independientes; el teclado del play no selecciona la tarjeta", () => {
        const volume = { ...SPAN_VOLUMES[0], mediaId: 1 }
        const onFocusCard = vi.fn()
        const onPlayVolume = vi.fn()
        render(<LazyMotion features={domMax}>
            <TimelineVolumeCard volume={volume} isRead={false} isFocused={false}
                onFocusCard={onFocusCard} onPlayVolume={onPlayVolume} />
        </LazyMotion>)
        const select = screen.getByRole("button", { name: `Seleccionar ${volume.title} en la línea de tiempo` })
        const play = screen.getByRole("button", { name: /^Reproducir/ })
        expect(select).not.toContainElement(play)
        act(() => play.focus())
        expect(fireEvent.keyDown(play, { key: "Enter" })).toBe(true)
        fireEvent.click(play) // Activación nativa tras Enter; happy-dom no sintetiza este clic.
        expect(onPlayVolume).toHaveBeenCalledTimes(1)
        expect(onFocusCard).not.toHaveBeenCalled()
        fireEvent.click(select)
        expect(onFocusCard).toHaveBeenCalledWith(volume.id)
        expect(select.closest("article")).toHaveFocus()
    })

    it("en vista compacta expone el número corto del lapso (#01) cuando el lomo lateral se oculta en móvil", () => {
        const volume = { ...SPAN_VOLUMES[0], order: 1, mediaId: 1 }
        render(<LazyMotion features={domMax}>
            <TimelineVolumeCard volume={volume} isRead={false} isFocused={false} />
        </LazyMotion>)

        expect(screen.getAllByText(/#01/).length).toBeGreaterThanOrEqual(2)
        const aside = document.querySelector(`#timeline-card-${volume.id} aside`)
        expect(aside).toHaveClass("hidden", "sm:flex")
    })

    it("en tarjeta expandida usa ancho fluido hasta xl, acordeón xl:hidden y objetivos táctiles sin encoger a h-7/w-7", () => {
        const volume = { ...SPAN_VOLUMES[0], mediaId: 1, episodesCount: 10 }
        const { container } = render(<LazyMotion features={domMax}>
            <TimelineVolumeCard
                volume={volume}
                isRead={false}
                isFocused
                onMarathon={vi.fn()}
                onToggleDetails={vi.fn()}
            />
        </LazyMotion>)

        const article = container.querySelector(`#timeline-card-${volume.id}`)
        expect(article).toHaveClass("max-w-3xl", "xl:max-w-[660px]")

        const accordion = container.querySelector(`#volume-details-${volume.id}`)
        expect(accordion).toHaveClass("xl:hidden")

        const detailsBtn = screen.getByRole("button", { name: `Ver detalles y trasfondo de ${volume.title}` })
        expect(detailsBtn).toHaveClass("h-11", "w-11")
        expect(detailsBtn).not.toHaveClass("h-7")

        const marathonBtn = screen.getByRole("button", { name: `Añadir ${volume.title} a Mi Lista` })
        expect(marathonBtn).toHaveClass("h-11", "w-11")
        expect(marathonBtn).not.toHaveClass("w-7")
        expect(marathonBtn).not.toHaveClass("h-7")
    })
})
