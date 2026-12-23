package continuity

import (
	"testing"
	"time"

	"kamehouse/internal/database/models"

	"github.com/stretchr/testify/require"
)

func TestMarathonCompletionClearsResumeAndBlocksStaleLowerHeartbeat(t *testing.T) {
	m, tm, gdb := newPersistenceFixture(t)

	// 1. Mid-episode progress puts episode 1 into "Continuar viendo".
	tm.UpdateProgress(1, 42, 1, 600, 1440)
	require.True(t, m.GetWatchHistoryItem(42).Found)
	require.Len(t, m.GetWatchHistory(), 1)

	// 2. Marathon early-advance sends completion heartbeat (total, total).
	tm.UpdateProgress(1, 42, 1, 1440, 1440)

	// Immediately cleared from "Continuar viendo" (both single item and full history).
	require.False(t, m.GetWatchHistoryItem(42).Found)
	require.Empty(t, m.GetWatchHistory())

	// 3. Stale lower-timestamp heartbeat arrives right after (e.g. WS vs HTTP race or unmount).
	tm.UpdateProgress(1, 42, 1, 1315, 1440)
	tm.UpdateProgress(1, 42, 1, 10, 1440)

	// Must NOT resurrect in "Continuar viendo".
	require.False(t, m.GetWatchHistoryItem(42).Found)
	require.Empty(t, m.GetWatchHistory())

	// SQLite watch_histories must retain the completed (1440, 1440) state, not the stale 1315 or 10.
	tm.flush()
	var row models.WatchHistory
	require.NoError(t, gdb.Where("account_id = ? AND media_id = ? AND episode_number = ?", 1, 42, 1).First(&row).Error)
	require.Equal(t, 1440.0, row.CurrentTime)
	require.Equal(t, 1440.0, row.Duration)
}

func TestCompletionPromotesOlderUnfinishedEpisodeAndReloadFiltersCompleted(t *testing.T) {
	m, _, _ := newPersistenceFixture(t)

	// Episode 1 unfinished at 300/1440.
	require.NoError(t, m.UpdateWatchHistoryItem(&UpdateWatchHistoryItemOptions{
		MediaID: 77, EpisodeNumber: 1, CurrentTime: 300, Duration: 1440,
	}))
	time.Sleep(5 * time.Millisecond)

	// Episode 2 watched to 500/1440 then completed at 1440/1440.
	require.NoError(t, m.UpdateWatchHistoryItem(&UpdateWatchHistoryItemOptions{
		MediaID: 77, EpisodeNumber: 2, CurrentTime: 500, Duration: 1440,
	}))
	require.Equal(t, 2, m.GetWatchHistoryItem(77).Item.EpisodeNumber)

	require.NoError(t, m.UpdateWatchHistoryItem(&UpdateWatchHistoryItemOptions{
		MediaID: 77, EpisodeNumber: 2, CurrentTime: 1440, Duration: 1440,
	}))
	// Episode 1 (still unfinished) should now be surfaced, not completed episode 2.
	item := m.GetWatchHistoryItem(77)
	require.True(t, item.Found)
	require.Equal(t, 1, item.Item.EpisodeNumber)

	// Seed a legacy completed item directly in fileCacher; ensureLoaded must ignore it.
	require.NoError(t, m.fileCacher.Set(*m.watchHistoryFileCacheBucket, "88_1", &WatchHistoryItem{
		MediaID: 88, EpisodeNumber: 1, CurrentTime: 1400, Duration: 1440, TimeUpdated: time.Now(),
	}))
	reopened := &Manager{fileCacher: m.fileCacher, watchHistoryFileCacheBucket: m.watchHistoryFileCacheBucket, logger: m.logger}
	require.False(t, reopened.GetWatchHistoryItem(88).Found)
	require.NotContains(t, reopened.GetWatchHistory(), 88)
}
