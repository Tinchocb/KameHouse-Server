package mediastream

import (
	"testing"

	"kamehouse/internal/mediastream/videofile"
)

func mkInfo(ext string, video *videofile.Video, audioCodecs ...string) *videofile.MediaInfo {
	info := &videofile.MediaInfo{Extension: ext, Video: video}
	for _, c := range audioCodecs {
		info.Audios = append(info.Audios, videofile.Audio{Codec: c})
	}
	return info
}

// mkInfoDefault is like mkInfo but marks the audio track at defaultIdx as the default,
// so tests can verify the default-track codec check honors the flag over track order.
func mkInfoDefault(ext string, video *videofile.Video, defaultIdx int, audioCodecs ...string) *videofile.MediaInfo {
	info := &videofile.MediaInfo{Extension: ext, Video: video}
	for i, c := range audioCodecs {
		info.Audios = append(info.Audios, videofile.Audio{Codec: c, IsDefault: i == defaultIdx})
	}
	return info
}

func TestIsDirectPlayableByClient(t *testing.T) {
	chromium := &ClientCapabilities{Matroska: true, Vp9: true, Av1: true}
	firefox := &ClientCapabilities{Matroska: false, Vp9: true, Av1: true}
	hevcCapable := &ClientCapabilities{Matroska: true, Hevc: true, Hevc10Bit: true, Vp9: true}

	cases := []struct {
		name string
		info *videofile.MediaInfo
		caps *ClientCapabilities
		want bool
	}{
		// Legacy clients (nil caps) keep the previous Chromium assumptions.
		{"legacy mkv h264+aac", mkInfo("mkv", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "aac"), nil, true},
		{"legacy mkv ac3 only", mkInfo("mkv", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "ac3"), nil, false},
		{"legacy avi", mkInfo("avi", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "aac"), nil, false},
		// Hi10P H.264 is not decodable by any browser, even legacy clients.
		{"legacy mkv h264 hi10p", mkInfo("mkv", &videofile.Video{Codec: "h264", PixFmt: "yuv420p10le"}, "aac"), nil, false},

		// Matroska support is client-dependent.
		{"firefox mkv h264+aac", mkInfo("mkv", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "aac"), firefox, false},
		{"chromium mkv h264+aac", mkInfo("mkv", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "aac"), chromium, true},

		// HEVC requires the client to have probed support.
		{"chromium no hevc", mkInfo("mkv", &videofile.Video{Codec: "hevc", PixFmt: "yuv420p"}, "aac"), chromium, false},
		{"hevc capable 8bit", mkInfo("mkv", &videofile.Video{Codec: "hevc", PixFmt: "yuv420p"}, "aac"), hevcCapable, true},
		{"hevc capable main10", mkInfo("mkv", &videofile.Video{Codec: "hevc", PixFmt: "yuv420p10le"}, "aac"), hevcCapable, true},
		{"hevc main10 without 10bit cap", mkInfo("mkv", &videofile.Video{Codec: "hevc", PixFmt: "yuv420p10le"}, "aac"), &ClientCapabilities{Matroska: true, Hevc: true}, false},

		// Audio: when an explicit IsDefault flag points ONLY to undecodable tracks, fall back
		// to transcode so we don't silently play a secondary language. When NO track is flagged
		// default, Chromium skips undecodable tracks (AC-3/DTS) and plays the first decodable one.
		{"ac3 with cap", mkInfo("mp4", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "ac3"), &ClientCapabilities{Ac3: true}, true},
		{"ac3 without cap", mkInfo("mp4", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "ac3"), chromium, false},
		{"ac3 plus aac without default flag", mkInfo("mp4", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "ac3", "aac"), chromium, true},
		{"dts plus aac without default flag", mkInfo("mkv", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "dts", "aac"), chromium, true},
		{"ac3 flagged default plus aac secondary", mkInfoDefault("mp4", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, 0, "ac3", "aac"), chromium, false},
		{"aac plus ac3 without default flag", mkInfo("mp4", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "aac", "ac3"), chromium, true},
		// Explicit default flag wins over track order: aac first but ac3 flagged default → transcode.
		{"ac3 flagged default over aac first", mkInfoDefault("mp4", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, 1, "aac", "ac3"), chromium, false},
		{"dts with cap", mkInfo("mp4", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "dts"), &ClientCapabilities{Dts: true}, true},

		// Audio-only files are playable if the container/codecs pass.
		{"audio only mp4", mkInfo("mp4", nil, "aac"), chromium, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isDirectPlayableByClient(tc.info, tc.caps); got != tc.want {
				t.Errorf("isDirectPlayableByClient() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestIsDirectPlayableMultiAudioAndPreferences(t *testing.T) {
	strPtr := func(s string) *string { return &s }
	hevc10 := &videofile.Video{Codec: "hevc", PixFmt: "yuv420p10le"}
	desktopCaps := func(profile, lang string) *ClientCapabilities {
		return &ClientCapabilities{
			Matroska:              true,
			Hevc:                  true,
			Hevc10Bit:             true,
			NativeAudioTracks:     true,
			PreferredAudioProfile: profile,
			PreferredAudioLang:    lang,
		}
	}
	webNoNativeTracks := func(profile string) *ClientCapabilities {
		return &ClientCapabilities{
			Matroska:              true,
			Hevc:                  true,
			Hevc10Bit:             true,
			NativeAudioTracks:     false,
			PreferredAudioProfile: profile,
		}
	}

	// Super Hero real track layout: AC-3 is the first IsDefault=true, but FLAC Latino
	// (index 6) is ALSO IsDefault=true and matches the viewer's "latino" preference.
	superHero := &videofile.MediaInfo{
		Extension: "mkv",
		Video:     hevc10,
		Audios: []videofile.Audio{
			{Index: 0, Language: strPtr("ja"), Title: strPtr("Japanese"), Codec: "flac", Channels: 2, IsDefault: false},
			{Index: 1, Language: strPtr("es"), Title: strPtr("Español Latino AMZN"), Codec: "ac3", Channels: 6, IsDefault: true},
			{Index: 2, Language: strPtr("es"), Title: strPtr("Español Latino AMZN"), Codec: "eac3", Channels: 6, IsDefault: false},
			{Index: 3, Language: strPtr("es"), Title: strPtr("Latino AAC Crunchyroll"), Codec: "aac", Channels: 2, IsDefault: false},
			{Index: 4, Language: strPtr("es"), Title: strPtr("Castellano CR"), Codec: "ac3", Channels: 2, IsDefault: false},
			{Index: 5, Language: strPtr("ja"), Title: strPtr("Japonés DTS 5.1"), Codec: "dts", Channels: 6, IsDefault: true},
			{Index: 6, Language: strPtr("es"), Title: strPtr("Español Latino (Insert Song) by aensy77"), Codec: "flac", Channels: 2, IsDefault: true},
		},
	}

	// Daima: track 0 is Latino E-AC-3 (default), track 1 is Japanese FLAC.
	daima := &videofile.MediaInfo{
		Extension: "mkv",
		Video:     hevc10,
		Audios: []videofile.Audio{
			{Index: 0, Language: strPtr("es"), Title: strPtr("Latino"), Codec: "eac3", Channels: 6, IsDefault: true},
			{Index: 1, Language: strPtr("ja"), Title: strPtr("[JPBD] Japanese 5.1"), Codec: "flac", Channels: 6, IsDefault: false},
		},
	}

	// Movie with Latino in BOTH AC-3 5.1 (default) and AAC 2.0 (secondary), plus Japanese FLAC.
	latinoDualCodec := &videofile.MediaInfo{
		Extension: "mkv",
		Video:     hevc10,
		Audios: []videofile.Audio{
			{Index: 0, Language: strPtr("ja"), Title: strPtr("Japanese"), Codec: "flac", Channels: 2, IsDefault: false},
			{Index: 1, Language: strPtr("es"), Title: strPtr("Latino 5.1"), Codec: "ac3", Channels: 6, IsDefault: true},
			{Index: 2, Language: strPtr("es"), Title: strPtr("Latino 2.0"), Codec: "aac", Channels: 2, IsDefault: false},
		},
	}

	// Z Kai E003: ONLY E-AC-3 tracks — never direct-playable without E-AC-3 decoder.
	allEac3 := &videofile.MediaInfo{
		Extension: "mkv",
		Video:     hevc10,
		Audios: []videofile.Audio{
			{Index: 0, Language: strPtr("es"), Title: strPtr("Spanish"), Codec: "eac3", Channels: 2, IsDefault: true},
			{Index: 1, Language: strPtr("en"), Title: strPtr("English"), Codec: "eac3", Channels: 2, IsDefault: false},
		},
	}

	cases := []struct {
		name string
		info *videofile.MediaInfo
		caps *ClientCapabilities
		want bool
	}{
		{"Super Hero desktop latino → direct play", superHero, desktopCaps("latino", ""), true},
		{"Super Hero web without audioTracks latino → direct play (track 6 is first decodable default)", superHero, webNoNativeTracks("latino"), true},
		{"Super Hero desktop japanese → direct play (native audioTracks switches to track 0 FLAC)", superHero, desktopCaps("japanese", ""), true},
		{"Super Hero web without audioTracks japanese → transcode (browser default would be track 6 Latino)", superHero, webNoNativeTracks("japanese"), false},
		{"Super Hero without preference → direct play (has decodable default track 6)", superHero, webNoNativeTracks(""), true},
		{"Daima japanese → direct play (Chromium skips E-AC-3 and plays track 1 FLAC)", daima, desktopCaps("japanese", ""), true},
		{"Daima japanese even without nativeAudioTracks → direct play", daima, webNoNativeTracks("japanese"), true},
		{"Daima latino → transcode (only Latino track is E-AC-3)", daima, desktopCaps("latino", ""), false},
		{"Dual-codec Latino desktop → direct play (switches to Latino AAC)", latinoDualCodec, desktopCaps("latino", ""), true},
		{"Dual-codec Latino web without audioTracks → transcode (browser default would be Japanese FLAC)", latinoDualCodec, webNoNativeTracks("latino"), false},
		{"All E-AC-3 → transcode even with preference", allEac3, desktopCaps("latino", ""), false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := isDirectPlayableByClient(tc.info, tc.caps); got != tc.want {
				t.Errorf("isDirectPlayableByClient() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestResolveStreamType(t *testing.T) {
	chromium := &ClientCapabilities{Matroska: true, Vp9: true, Av1: true}

	// Playable by chromium; needs a transcode for a client without Matroska/HEVC.
	playable := mkInfo("mkv", &videofile.Video{Codec: "h264", PixFmt: "yuv420p"}, "aac")
	unplayable := mkInfo("mkv", &videofile.Video{Codec: "hevc", PixFmt: "yuv420p"}, "aac")

	cases := []struct {
		name      string
		requested StreamType
		info      *videofile.MediaInfo
		caps      *ClientCapabilities
		policy    playbackPolicy
		want      StreamType
	}{
		// Direct → Transcode fallback when the client can't decode the file.
		{"direct playable stays direct", StreamTypeDirect, playable, chromium, playbackPolicy{}, StreamTypeDirect},
		{"direct unplayable falls back", StreamTypeDirect, unplayable, chromium, playbackPolicy{}, StreamTypeTranscode},
		// DirectPlayOnly accepts a hard failure over a transcode.
		{"directPlayOnly suppresses fallback", StreamTypeDirect, unplayable, chromium, playbackPolicy{directPlayOnly: true}, StreamTypeDirect},

		// Transcode → Direct upgrade when the client decodes natively.
		{"transcode playable upgrades", StreamTypeTranscode, playable, chromium, playbackPolicy{}, StreamTypeDirect},
		{"transcode unplayable stays", StreamTypeTranscode, unplayable, chromium, playbackPolicy{}, StreamTypeTranscode},
		// The setting under test: keep transcoding even though direct play would work.
		{"disableAutoSwitch suppresses upgrade", StreamTypeTranscode, playable, chromium, playbackPolicy{disableAutoSwitchToDirect: true}, StreamTypeTranscode},
		// nil caps must never trigger the upgrade — this is what keeps an audio-track
		// switch (which deliberately withholds caps) on HLS.
		{"nil caps never upgrades", StreamTypeTranscode, playable, nil, playbackPolicy{}, StreamTypeTranscode},
		// directPlayOnly is a hard promise for transcode requests too: the fallback after
		// a decode error and the audio-track switch (nil caps) must both stay direct.
		{"directPlayOnly serves transcode request direct", StreamTypeTranscode, unplayable, chromium, playbackPolicy{directPlayOnly: true}, StreamTypeDirect},
		{"directPlayOnly keeps audio switch direct", StreamTypeTranscode, playable, nil, playbackPolicy{directPlayOnly: true}, StreamTypeDirect},

		// Optimized is resolved elsewhere and must pass through untouched.
		{"optimized untouched", StreamTypeOptimized, playable, chromium, playbackPolicy{}, StreamTypeOptimized},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, _ := resolveStreamType(tc.requested, tc.info, tc.caps, tc.policy)
			if got != tc.want {
				t.Errorf("resolveStreamType(%v) = %v, want %v", tc.requested, got, tc.want)
			}
		})
	}
}

func TestClientCapabilitiesFingerprint(t *testing.T) {
	var nilCaps *ClientCapabilities
	if nilCaps.fingerprint() != "legacy" {
		t.Errorf("nil caps fingerprint = %q, want legacy", nilCaps.fingerprint())
	}
	a := &ClientCapabilities{Hevc: true}
	b := &ClientCapabilities{Ac3: true}
	if a.fingerprint() == b.fingerprint() {
		t.Error("different capabilities must produce different fingerprints")
	}
	c := &ClientCapabilities{Hevc: true, NativeAudioTracks: true}
	d := &ClientCapabilities{Hevc: true, NativeAudioTracks: true, PreferredAudioProfile: "latino"}
	e := &ClientCapabilities{Hevc: true, NativeAudioTracks: true, PreferredAudioProfile: "japanese"}
	if a.fingerprint() == c.fingerprint() {
		t.Error("NativeAudioTracks must change fingerprint")
	}
	if c.fingerprint() == d.fingerprint() || d.fingerprint() == e.fingerprint() {
		t.Error("PreferredAudioProfile must change fingerprint")
	}
}
