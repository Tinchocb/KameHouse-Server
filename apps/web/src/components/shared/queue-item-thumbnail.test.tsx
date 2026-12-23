import { fireEvent, render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { QueueItemThumbnail, queueThumbnailCandidates } from "./queue-item-thumbnail"

beforeEach(() => {
    vi.stubGlobal(
        "IntersectionObserver",
        class {
            constructor(private readonly callback: IntersectionObserverCallback) {}
            observe(target: Element) {
                this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
            }
            unobserve() {}
            disconnect() {}
        },
    )
})

describe("queueThumbnailCandidates", () => {
    it("deriva video-thumbnail desde playableUrl cuando el ítem no tiene thumbnail guardado", () => {
        const candidates = queueThumbnailCandidates({ playableUrl: "/dbz/ep1.mkv" })
        expect(candidates).toHaveLength(1)
        expect(candidates[0]).toContain("/api/v1/video-thumbnail?path=%2Fdbz%2Fep1.mkv")
    })

    it("no duplica video-thumbnail cuando la miniatura principal ya apunta a /api/v1/video-thumbnail", () => {
        const candidates = queueThumbnailCandidates({
            thumbnail: "/api/v1/video-thumbnail?path=%2Fdbz%2Fep1.mkv&v=1-2",
            fallbackThumbnail: "/sagas/saiyajin.webp",
            playableUrl: "/dbz/ep1.mkv",
        })
        expect(candidates).toEqual([
            "/api/v1/video-thumbnail?path=%2Fdbz%2Fep1.mkv&v=1-2",
            "/sagas/saiyajin.webp",
        ])
    })

    it("intercala video-thumbnail entre un still remoto y el respaldo de saga", () => {
        const candidates = queueThumbnailCandidates({
            thumbnail: "https://image.tmdb.org/t/p/w780/ep1.jpg",
            fallbackThumbnail: "/sagas/saiyajin.webp",
            playableUrl: "/dbz/ep1.mkv",
        })
        expect(candidates).toHaveLength(3)
        expect(candidates[0]).toBe("https://image.tmdb.org/t/p/w780/ep1.jpg")
        expect(candidates[1]).toContain("/api/v1/video-thumbnail?path=%2Fdbz%2Fep1.mkv")
        expect(candidates[2]).toBe("/sagas/saiyajin.webp")
    })
})

describe("QueueItemThumbnail", () => {
    it("avanza al respaldo cuando falla la miniatura principal", () => {
        const { container } = render(
            <QueueItemThumbnail
                item={{
                    title: "Dragon Ball Z",
                    playableUrl: "/dbz/ep1.mkv",
                    thumbnail: "/api/v1/video-thumbnail?path=%2Fdbz%2Fep1.mkv&v=1-2",
                    fallbackThumbnail: "/sagas/saiyajin.webp",
                }}
                alt="Dragon Ball Z"
            />,
        )

        const firstImg = container.querySelector("img") as HTMLImageElement
        expect(firstImg).not.toBeNull()
        expect(firstImg.getAttribute("src")).toContain("/api/v1/video-thumbnail")

        fireEvent.error(firstImg)

        const fallbackImg = container.querySelector("img") as HTMLImageElement
        expect(fallbackImg).not.toBeNull()
        expect(fallbackImg.getAttribute("src")).toBe("/sagas/saiyajin.webp")
    })

    it("muestra el emptyFallback cuando no hay miniatura ni playableUrl", () => {
        const { getByText } = render(
            <QueueItemThumbnail
                item={{ title: "Vacío", playableUrl: "" }}
                alt="Vacío"
                emptyFallback={<span>Sin imagen</span>}
            />,
        )
        expect(getByText("Sin imagen")).toBeTruthy()
    })
})
