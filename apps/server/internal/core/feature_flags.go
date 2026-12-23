package core

import (
	"sync"

	"github.com/rs/zerolog"
)

type (
	FeatureKey     string
	FeatureManager struct {
		mu               sync.RWMutex
		disabledFeatures map[FeatureKey]bool
		DisabledFeatures []FeatureKey
	}
)

const (
	// ViewSettings allows viewing the settings page.
	ViewSettings FeatureKey = "ViewSettings"
	// ViewLogs allows viewing the logs.
	ViewLogs FeatureKey = "ViewLogs"
	// UpdateSettings allows updating the settings.
	UpdateSettings FeatureKey = "UpdateSettings"
	// ManageLocalAnimeLibrary encompasses all updates to the local anime library.
	//	- Refreshing library, update local files, opening directory etc.
	ManageLocalAnimeLibrary FeatureKey = "ManageLocalAnimeLibrary"
	// ManageLists allows managing Platform/Custom source/Local lists.
	//	- Adding/updating/removing entries
	ManageLists FeatureKey = "ManageLists"
	// RefreshMetadata allows refreshing anime metadata from Platform and custom sources.
	RefreshMetadata    FeatureKey = "RefreshMetadata"
	WatchingLocalAnime FeatureKey = "WatchingLocalAnime"
	Proxy              FeatureKey = "Proxy"
)

func NewFeatureManager(logger *zerolog.Logger, flags KameHouseFlags) *FeatureManager {
	ret := &FeatureManager{
		disabledFeatures: make(map[FeatureKey]bool),
		DisabledFeatures: flags.DisableFeatures,
	}

	if flags.LockDown {
		ret.DisabledFeatures = append(append([]FeatureKey(nil), ret.DisabledFeatures...), []FeatureKey{
			ViewSettings,
			ViewLogs,
			UpdateSettings,
			RefreshMetadata,
			WatchingLocalAnime,
			Proxy,
		}...)
	}

	for _, key := range ret.DisabledFeatures {
		ret.disabledFeatures[key] = true
	}

	if len(ret.DisabledFeatures) > 0 {
		logger.Warn().Msgf("app: Disabled features: %s", ret.DisabledFeatures)
	}

	return ret
}

func (m *FeatureManager) IsDisabled(key FeatureKey) bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	_, ok := m.disabledFeatures[key]
	return ok
}

func (m *FeatureManager) HasDisabledFeatures() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return len(m.DisabledFeatures) > 0
}

// GetDisabledFeatures devuelve una copia de la lista.
func (m *FeatureManager) GetDisabledFeatures() []FeatureKey {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := make([]FeatureKey, len(m.DisabledFeatures))
	copy(out, m.DisabledFeatures)
	return out
}
