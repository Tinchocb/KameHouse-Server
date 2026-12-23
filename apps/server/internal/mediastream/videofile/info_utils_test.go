package videofile

import (
	"crypto/sha1"
	"encoding/hex"
	"testing"

	"github.com/stretchr/testify/require"
)

func hashOf(t *testing.T, path string) string {
	t.Helper()
	h, err := GetHashFromPath(path)
	require.NoError(t, err)
	return h
}

// El origen de la URL interna de Drive depende de cómo arrancó el servidor; el archivo lo
// identifican fileId y revision. En los logs, el mismo archivo se volvía a analizar con
// ffprobe al pasar el servidor de 43211 a 43212.
func TestGetHashFromPathIgnoresDriveLoopbackOrigin(t *testing.T) {
	const q = "/api/v1/drive/play?ext=.mkv&fileId=abc&revision=r1"
	base := hashOf(t, "http://127.0.0.1:43211"+q+"&internal=t1")

	require.Equal(t, base, hashOf(t, "http://127.0.0.1:43212"+q+"&internal=t2"), "otro puerto")
	require.Equal(t, base, hashOf(t, "https://192.168.1.5:50123"+q), "host configurado y TLS")
	require.Equal(t, base, hashOf(t, "http://[::1]:43211"+q), "IPv6")

	// Las cachés creadas con el origen por defecto conservan su hash.
	legacy := sha1.Sum([]byte("http://127.0.0.1:43211" + q))
	require.Equal(t, hex.EncodeToString(legacy[:]), base)

	require.NotEqual(t, base, hashOf(t, "http://127.0.0.1:43211/api/v1/drive/play?ext=.mkv&fileId=abc&revision=r2"), "otra revisión")
	require.NotEqual(t, base, hashOf(t, "http://127.0.0.1:43211/api/v1/drive/play?ext=.mkv&fileId=xyz&revision=r1"), "otro archivo")
}

// Fuera de la ruta de Drive el origen sigue contando: dos servidores no comparten caché.
func TestGetHashFromPathKeepsOriginOfOtherURLs(t *testing.T) {
	require.NotEqual(t, hashOf(t, "http://10.0.0.1:8080/video.mkv"), hashOf(t, "http://10.0.0.2:8080/video.mkv"))
}
