import { describe, it, expect } from "vitest"
import { parseDriveFileId, resolveMpvAudioTrackIndex, resolveMpvPlayTarget } from "./mpv-target"

describe("mpv-target", () => {
    it("parses fileId from gdrive paths", () => {
        expect(parseDriveFileId("gdrive://abc123_XYZ/Dragon Ball/Super Hero.mkv")).toBe("abc123_XYZ")
        expect(parseDriveFileId("gdrive://onlyId")).toBe("onlyId")
        expect(parseDriveFileId("E:\\Anime\\ep1.mkv")).toBeNull()
        expect(parseDriveFileId("gdrive:///missing-id.mkv")).toBeNull()
    })

    it("returns local filesystem paths untouched", () => {
        expect(
            resolveMpvPlayTarget({
                streamUrl: "E:\\Anime\\Super Hero.mkv",
                serverBaseUrl: "http://127.0.0.1:43211",
                authorizeUrl: (raw) => raw,
            }),
        ).toBe("E:\\Anime\\Super Hero.mkv")
    })

    it("resolves gdrive paths to the absolute Direct Play proxy URL with revision and token", () => {
        const url = resolveMpvPlayTarget({
            streamUrl: "gdrive://13-rQFrk9/Super Hero.mkv",
            containerStreamUrl: "/api/v1/drive/play?fileId=13-rQFrk9&revision=rev42&token=sig1",
            serverBaseUrl: "http://127.0.0.1:43211",
            authorizeUrl: (raw) => raw,
        })
        expect(url).toBe("http://127.0.0.1:43211/api/v1/drive/play?fileId=13-rQFrk9&revision=rev42&token=sig1")
    })

    it("bypasses HLS master.m3u8 and points mpv directly to /api/v1/drive/play while preserving auth token", () => {
        const url = resolveMpvPlayTarget({
            streamUrl: "gdrive://zkai003/Z Kai E003.mkv",
            containerStreamUrl: "/api/v1/mediastream/transcode/master.m3u8?token=hmac99",
            serverBaseUrl: "http://127.0.0.1:43211",
            authorizeUrl: (raw) => raw,
        })
        expect(url).toBe("http://127.0.0.1:43211/api/v1/drive/play?fileId=zkai003&token=hmac99")
    })

    it("applies session authorization when no container token is present", () => {
        const url = resolveMpvPlayTarget({
            streamUrl: "gdrive://daima01/Daima E01.mkv",
            serverBaseUrl: "http://127.0.0.1:43211",
            authorizeUrl: (raw) => `http://127.0.0.1:43211${raw}&token=sessionTok`,
        })
        expect(url).toBe("http://127.0.0.1:43211/api/v1/drive/play?fileId=daima01&token=sessionTok")
    })

    it("maps 0-based container audio index to 1-based mpv --aid safely", () => {
        const tracks = [{ index: 0 }, { index: 1 }, { index: 6 }]
        expect(resolveMpvAudioTrackIndex(tracks, 0)).toBe(1)
        expect(resolveMpvAudioTrackIndex(tracks, 6)).toBe(3)
        expect(resolveMpvAudioTrackIndex(tracks, 99)).toBeUndefined()
        expect(resolveMpvAudioTrackIndex([], 0)).toBeUndefined()
    })
})
