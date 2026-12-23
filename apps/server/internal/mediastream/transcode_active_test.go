package mediastream

import (
	"path/filepath"
	"testing"

	"kamehouse/internal/database/models"
	"kamehouse/internal/mediastream/videofile"

	"github.com/rs/zerolog"
	"github.com/stretchr/testify/require"
)

type nopWSEventManager struct{}

func (nopWSEventManager) SendEvent(string, interface{})                         {}
func (nopWSEventManager) SendEventTo(string, string, interface{}, ...bool)      {}

func TestHasActiveTranscodeClearsAfterShutdown(t *testing.T) {
	base := t.TempDir()
	logger := zerolog.Nop()
	repo := NewRepository(&NewRepositoryOptions{
		Logger:         &logger,
		WSEventManager: nopWSEventManager{},
	})
	t.Cleanup(repo.OnCleanup)

	// Uninitialized repo must report false.
	require.False(t, repo.HasActiveTranscode())

	settings := &models.MediastreamSettings{
		TranscodeEnabled: true,
		TranscodeHwAccel: "disabled",
		TranscodeThreads: 1,
	}
	require.True(t, repo.InitializeModules(settings, base, filepath.Join(base, "transcode")))
	require.True(t, repo.TranscoderIsInitialized())
	require.False(t, repo.HasActiveTranscode(), "idle transcoder with no clients must not report active")

	// Cached containers in mediaContainers (which outlive ShutdownTranscodeStream) must NOT
	// lock HasActiveTranscode() to true.
	transcodeContainer := &MediaContainer{
		Filepath:   "/dbz/ep245.mkv",
		Hash:       "hash-ep245",
		StreamType: StreamTypeTranscode,
		MediaInfo:  &videofile.MediaInfo{Sha: "hash-ep245"},
	}
	repo.playbackManager.mediaContainers.Set("hash-ep245|caps", transcodeContainer)
	require.NotEmpty(t, repo.ActiveVideoFileHashes(), "ActiveVideoFileHashes still protects cached container")
	require.False(t, repo.HasActiveTranscode(), "mediaContainers cache alone must not mark transcode active")

	// Direct play and optimized clients must NOT mark transcode active.
	repo.playbackManager.clientMediaContainers.Set("client-direct", &MediaContainer{
		Filepath:   "/db/ep083.mkv",
		Hash:       "hash-db83",
		StreamType: StreamTypeDirect,
		MediaInfo:  &videofile.MediaInfo{Sha: "hash-db83"},
	})
	repo.playbackManager.clientMediaContainers.Set("client-opt", &MediaContainer{
		Filepath:   "/db/ep084.mkv",
		Hash:       "hash-db84",
		StreamType: StreamTypeOptimized,
		MediaInfo:  &videofile.MediaInfo{Sha: "hash-db84"},
	})
	require.False(t, repo.HasActiveTranscode(), "direct/optimized clients must not mark transcode active")

	// A live transcode client MUST report active.
	repo.playbackManager.clientMediaContainers.Set("client-transcode", transcodeContainer)
	require.True(t, repo.HasActiveTranscode())

	// Shutting down the transcode client MUST immediately clear HasActiveTranscode() even
	// though mediaContainers still caches the container.
	repo.ShutdownTranscodeStream("client-transcode")
	require.False(t, repo.HasActiveTranscode(), "transcode must not remain active after ShutdownTranscodeStream")
	require.Contains(t, repo.ActiveVideoFileHashes(), "hash-ep245", "cache hash remains tracked for file pruning")
}
