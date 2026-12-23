package mediastream

import (
	"fmt"
	"strings"
	"testing"
)

// Reescritura de una lista HLS de 2000 segmentos con clientId (OP-10). Cada petición de índice
// de video o audio pasa por aquí, así que el costo se paga por petición.
func BenchmarkWithClientIDPlaylistBaseline(b *testing.B) {
	var sb strings.Builder
	sb.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n")
	sb.WriteString("#EXT-X-MAP:URI=\"init.mp4\"\n")
	for i := range 2000 {
		fmt.Fprintf(&sb, "#EXTINF:6.000,\nseg-%05d.ts\n", i)
	}
	sb.WriteString("#EXT-X-ENDLIST\n")
	playlist := sb.String()

	b.SetBytes(int64(len(playlist)))
	b.ReportAllocs()
	for range b.N {
		_ = withClientID(playlist, "device-1")
	}
}
