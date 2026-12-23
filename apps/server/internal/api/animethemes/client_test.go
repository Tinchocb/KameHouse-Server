package animethemes

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rs/zerolog"
)

func TestIsDubGroup(t *testing.T) {
	cases := []struct {
		name  string
		group *apiGroup
		want  bool
	}{
		{"nil (original)", nil, false},
		{"english by slug", &apiGroup{Name: "English Version", Slug: "EN"}, true},
		{"4kids by slug", &apiGroup{Name: "English Version - 4Kids", Slug: "EN4Kids"}, true},
		{"korean by slug", &apiGroup{Name: "Korean Version", Slug: "KO"}, true},
		{"chinese by slug", &apiGroup{Name: "Chinese Version", Slug: "CN"}, true},
		// Idioma no listado en el set de slugs: cae al hint por nombre.
		{"spanish by name", &apiGroup{Name: "Latin-American Spanish Dub", Slug: "ES"}, true},
		{"german by name", &apiGroup{Name: "German Version", Slug: "DE"}, true},
		// Grupos que NO son dubs: mismo idioma, otro máster/broadcast.
		{"tv version", &apiGroup{Name: "TV Version", Slug: "TV"}, false},
		{"bd version", &apiGroup{Name: "BD Version", Slug: "BD"}, false},
		{"hd remaster", &apiGroup{Name: "HD Remaster", Slug: "HD"}, false},
		{"sound renewal", &apiGroup{Name: "Sound Renewal", Slug: "SoundRenewal"}, false},
	}
	for _, c := range cases {
		if got := isDubGroup(c.group); got != c.want {
			t.Errorf("isDubGroup(%+v) = %v, want %v", c.group, got, c.want)
		}
	}
}

func TestFlattenThemes(t *testing.T) {
	audio := func(link string) []apiVideo {
		return []apiVideo{{Audio: &apiAudio{Link: link}}}
	}

	parsed := apiResponse{Anime: []apiAnime{{
		Name: "Test",
		AnimeThemes: []apiTheme{
			{Slug: "OP1", Type: "OP", Group: nil, Entries: []apiEntry{
				{Episodes: "1-12", Version: 1, Videos: audio("https://a/op1v1.ogg")},
				{Episodes: "1-12", Version: 2, Videos: audio("https://a/op1v2.ogg")},
			}},
			// Dub: debe descartarse por completo aunque tenga audio.
			{Slug: "OP1", Type: "OP", Group: &apiGroup{Name: "English Version", Slug: "EN"}, Entries: []apiEntry{
				{Episodes: "1-12", Version: 1, Videos: audio("https://a/op1-en.ogg")},
			}},
			// Re-máster (mismo idioma): se conserva.
			{Slug: "ED1", Type: "ED", Group: &apiGroup{Name: "BD Version", Slug: "BD"}, Entries: []apiEntry{
				{Episodes: "1-12", Version: 1, Videos: audio("https://a/ed1-bd.ogg")},
			}},
			// Entry sin audio: se descarta.
			{Slug: "ED2", Type: "ED", Group: nil, Entries: []apiEntry{
				{Episodes: "13", Version: 1, Videos: []apiVideo{{Audio: nil}}},
			}},
		},
	}}}

	got := flattenThemes(parsed)

	// Esperados: OP1 v1, OP1 v2 (originales) + ED1-BD. NO el dub EN ni el ED2 sin audio.
	if len(got) != 3 {
		t.Fatalf("flattenThemes devolvió %d themes, want 3: %+v", len(got), got)
	}
	for _, th := range got {
		if th.AudioURL == "https://a/op1-en.ogg" {
			t.Errorf("el dub (English Version) no debería haber pasado el filtro")
		}
		if th.AudioURL == "" {
			t.Errorf("no debería haber themes sin AudioURL")
		}
	}
}

func TestFlattenThemesEmpty(t *testing.T) {
	if got := flattenThemes(apiResponse{}); got != nil {
		t.Errorf("flattenThemes(vacío) = %+v, want nil", got)
	}
}

func TestClient_UserAgentTimeoutAnd5xxRetry(t *testing.T) {
	logger := zerolog.Nop()
	defaultClient := NewClient(&logger, nil)
	if defaultClient.httpClient.Timeout != 25*time.Second {
		t.Fatalf("httpClient.Timeout = %v, want 25s", defaultClient.httpClient.Timeout)
	}

	var attempts atomic.Int32
	var gotUA atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		gotUA.Store(r.Header.Get("User-Agent"))
		switch n {
		case 1:
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusServiceUnavailable)
		case 2:
			w.WriteHeader(http.StatusBadGateway)
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"anime":[{"name":"DBZ","animethemes":[{"slug":"OP1","type":"OP","group":null,"animethemeentries":[{"episodes":"1-199","version":1,"videos":[{"audio":{"link":"https://a/op1.ogg"}}]}]}]}]}`))
		}
	}))
	defer srv.Close()

	c := &Client{
		logger:         &logger,
		httpClient:     srv.Client(),
		baseURL:        srv.URL,
		retryBaseDelay: 5 * time.Millisecond,
	}

	themes, err := c.fetchThemes(context.Background(), 813)
	if err != nil {
		t.Fatalf("fetchThemes failed after 503/502 retries: %v", err)
	}
	if attempts.Load() != 3 {
		t.Fatalf("attempts = %d, want 3", attempts.Load())
	}
	if ua, _ := gotUA.Load().(string); ua != userAgent {
		t.Fatalf("User-Agent = %q, want %q", ua, userAgent)
	}
	if len(themes) != 1 || themes[0].Slug != "OP1" {
		t.Fatalf("themes = %+v, want 1 OP1 theme", themes)
	}
}

func TestClient_Exhausts503RetriesReturnsStatusError(t *testing.T) {
	logger := zerolog.Nop()
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attempts.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	c := &Client{
		logger:         &logger,
		httpClient:     srv.Client(),
		baseURL:        srv.URL,
		retryBaseDelay: 2 * time.Millisecond,
	}

	_, err := c.fetchThemes(context.Background(), 56894)
	if err == nil || !strings.Contains(err.Error(), "503") {
		t.Fatalf("err = %v, want error containing 503", err)
	}
	if got := attempts.Load(); got != int32(maxRetries+1) {
		t.Fatalf("attempts = %d, want %d", got, maxRetries+1)
	}
}

func TestClient_RetriesTransientNetworkError(t *testing.T) {
	logger := zerolog.Nop()
	var attempts atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if attempts.Add(1) == 1 {
			if hj, ok := w.(http.Hijacker); ok {
				conn, _, err := hj.Hijack()
				if err == nil {
					_ = conn.Close()
					return
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"anime":[{"name":"Test","animethemes":[{"slug":"ED1","type":"ED","group":null,"animethemeentries":[{"episodes":"1-20","version":1,"videos":[{"audio":{"link":"https://a/ed1.ogg"}}]}]}]}]}`))
	}))
	defer srv.Close()

	c := &Client{
		logger:         &logger,
		httpClient:     srv.Client(),
		baseURL:        srv.URL,
		retryBaseDelay: 2 * time.Millisecond,
	}

	themes, err := c.fetchThemes(context.Background(), 225)
	if err != nil {
		t.Fatalf("fetchThemes failed after transient network error: %v", err)
	}
	if attempts.Load() < 2 {
		t.Fatalf("expected retry after connection close, attempts = %d", attempts.Load())
	}
	if len(themes) != 1 || themes[0].Slug != "ED1" {
		t.Fatalf("themes = %+v, want 1 ED1 theme", themes)
	}
}
