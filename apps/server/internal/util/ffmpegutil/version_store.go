package ffmpegutil

import (
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// persistedVersion es la versión de un binario junto con el tamaño y la fecha con que se leyó.
type persistedVersion struct {
	Size    int64     `json:"size"`
	ModTime time.Time `json:"modTime"`
	Version string    `json:"version"`
}

// versionStore guarda las versiones de los binarios entre arranques, en <cacheDir>/ffmpeg-versions.json.
// Sin esto, cada arranque lanzaba `ffmpeg -version` y `ffprobe -version` para el primer chequeo de salud,
// y ese chequeo tardaba medio segundo. Una entrada vale mientras el binario conserve el mismo tamaño y la
// misma fecha de modificación.
type versionStore struct {
	path    string
	mu      sync.Mutex
	loaded  bool
	entries map[string]persistedVersion
}

// versionStores tiene un almacén por directorio de caché.
var versionStores sync.Map

// versionStoreFor devuelve el almacén de cacheDir. Con cacheDir vacío no hay persistencia (nil).
func versionStoreFor(cacheDir string) *versionStore {
	if cacheDir == "" {
		return nil
	}
	if s, ok := versionStores.Load(cacheDir); ok {
		return s.(*versionStore)
	}
	actual, _ := versionStores.LoadOrStore(cacheDir, &versionStore{path: filepath.Join(cacheDir, "ffmpeg-versions.json")})
	return actual.(*versionStore)
}

// loadLocked lee el archivo la primera vez que hace falta. Si falta o está corrupto, se empieza de cero.
func (s *versionStore) loadLocked() {
	if s.loaded {
		return
	}
	s.loaded = true
	s.entries = map[string]persistedVersion{}
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return
	}
	var entries map[string]persistedVersion
	if err := json.Unmarshal(raw, &entries); err == nil && entries != nil {
		s.entries = entries
	}
}

// get devuelve la versión guardada si el binario no cambió desde que se leyó.
func (s *versionStore) get(resolved string, info os.FileInfo) (string, bool) {
	if s == nil {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	entry, ok := s.entries[resolved]
	if !ok || entry.Size != info.Size() || !entry.ModTime.Equal(info.ModTime()) {
		return "", false
	}
	return entry.Version, true
}

// put guarda una versión leída y reescribe el archivo de forma atómica. Si no se puede escribir, la
// versión sigue valiendo en memoria: el peor caso es volver a lanzar el proceso en el próximo arranque.
func (s *versionStore) put(resolved string, info os.FileInfo, version string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	s.entries[resolved] = persistedVersion{Size: info.Size(), ModTime: info.ModTime(), Version: version}
	raw, err := json.MarshalIndent(s.entries, "", "  ")
	if err != nil {
		return
	}
	if err := os.MkdirAll(filepath.Dir(s.path), 0o755); err != nil {
		return
	}
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o644); err != nil {
		return
	}
	_ = os.Rename(tmp, s.path)
}
