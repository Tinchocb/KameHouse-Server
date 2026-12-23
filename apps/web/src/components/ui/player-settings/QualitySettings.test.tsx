import { describe, it, expect, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import { QualitySettings } from "./QualitySettings"
import type { EpisodeSource } from "@/api/types/unified.types"

const sources = [
    { type: "local", url: "a.mkv", quality: "1080p", priority: 1, title: "Disco A" },
    { type: "local", url: "b.mkv", quality: "720p", priority: 2, title: "Disco B" },
] as unknown as EpisodeSource[]

function activeTitles() {
    return screen.getAllByRole("button", { pressed: true })
        .map(b => b.textContent)
}

describe("QualitySettings", () => {
    it("marca solo la fuente cuya URL se está reproduciendo", () => {
        render(<QualitySettings sources={sources} currentSourceUrl="b.mkv" currentSourceType="local" onSourceChange={vi.fn()} />)
        const active = activeTitles()
        expect(active).toHaveLength(1)
        expect(active[0]).toContain("Disco B")
    })

    it("sin coincidencia de URL cae al tipo, pero marca una sola", () => {
        render(<QualitySettings sources={sources} currentSourceUrl="/stream/xyz" currentSourceType="local" onSourceChange={vi.fn()} />)
        expect(activeTitles()).toHaveLength(1)
    })

    it("muestra título y descripción propios en Direct Stream y conserva el fallback en transcode normal", () => {
        const mixedSources = [
            { type: "transcode", url: "ds.m3u8", quality: "Video original", priority: 2, title: "Direct Stream", description: "Video original, solo audio convertido" },
            { type: "transcode", url: "tc.m3u8", quality: "Auto HLS", priority: 3, title: "Transcodificado" },
        ] as unknown as EpisodeSource[]
        render(<QualitySettings sources={mixedSources} currentSourceUrl="ds.m3u8" currentSourceType="transcode" onSourceChange={vi.fn()} />)
        expect(screen.getByText("Direct Stream")).toBeInTheDocument()
        expect(screen.getByText("Video original, solo audio convertido")).toBeInTheDocument()
        expect(screen.getByText("Transcodificado")).toBeInTheDocument()
        expect(screen.getByText("Convertido, con calidad adaptativa")).toBeInTheDocument()
    })
})
