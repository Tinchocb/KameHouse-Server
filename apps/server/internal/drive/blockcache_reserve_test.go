package drive

import "testing"

func TestBlockCacheDiskReserveFromEnv(t *testing.T) {
	cases := []struct {
		name string
		env  string
		want uint64
	}{
		{"sin variable usa la reserva por defecto", "", blockCacheDiskReserve},
		{"MB explícitos", "512", 512 << 20},
		{"cero desactiva la reserva", "0", 0},
		{"valor inválido usa la reserva por defecto", "diez", blockCacheDiskReserve},
		{"negativo usa la reserva por defecto", "-5", blockCacheDiskReserve},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("KAMEHOUSE_DRIVE_CACHE_RESERVE_MB", tc.env)
			if got := blockCacheDiskReserveFromEnv(); got != tc.want {
				t.Fatalf("reserva = %d, se esperaba %d", got, tc.want)
			}
		})
	}
}

func TestNewBlockCacheUsesConfiguredDiskReserve(t *testing.T) {
	t.Setenv("KAMEHOUSE_DRIVE_CACHE_RESERVE_MB", "256")
	c, err := NewBlockCache(t.TempDir(), 8, 1024)
	if err != nil {
		t.Fatal(err)
	}
	if c.diskReserve != 256<<20 {
		t.Fatalf("diskReserve = %d, se esperaba %d", c.diskReserve, 256<<20)
	}
}
