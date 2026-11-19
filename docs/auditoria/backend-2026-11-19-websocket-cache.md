# Optimización del backend — 19 de noviembre de 2026

Alcance: `apps/server`. Continúa las pasadas de octubre y noviembre. No reabre hallazgos ya corregidos.

## Estado previo comprobado

Antes de cambiar nada se revisaron en el código comprometido los hallazgos que `backend-go-plan.md` dejaba abiertos. Ya están aplicados:

- **RB-15** (miniaturas en frío): ffmpeg recibe un nombre `.jpg` (`handlers/thumbnail.go`).
- **RB-16** (orden compartido en `createLocalFiles`): `SeparateFilePathS` ya no reordena `potentialPrefixes` (`library/filesystem/mediapath.go`).
- **OP-01** y **OP-06** (llamadas duplicadas): AniList y la colección de biblioteca usan `singleflight` con `DoChan`, así que cada consulta espera con su propio contexto.
- **OP-02** y **OP-03** (matcher del escáner): `FuzzyMatchScore` recalcula los acrónimos solo si cambian, y `BayesianResolve` precalcula por archivo (`newBayesPre`).
- **RB-07** (carrera en `filecache`): `saveToFile` copia cada entrada por valor antes de serializar.
- **RB-22** (contabilidad de bytes en la caché de imágenes): `ThumbnailCache.Set` está serializado con `setMu`.
- **RB-23** (proxy de imágenes): `DisableAutoReadResponse`, sin leer el cuerpo entero en memoria.
- **Carrera de `FfmpegPath`/`FfprobePath`**: `InitializeModules` trabaja sobre una copia privada de los ajustes.

## Cambios

### 1. WebSocket: un cliente lento ya no frena a los demás

**Problema.** `SendEvent` escribía en cada conexión de forma síncrona, con un plazo de 2 s. Un cliente que dejaba de leer bloqueaba al emisor hasta 2 s por evento. El puente del dispatcher tiene un buffer de 100 eventos y descarta cuando se llena, así que los demás clientes perdían eventos mientras tanto.

**Cambio.** Cada `WSConn` tiene una cola de salida (1024 mensajes o 32 MiB) y un único escritor (`writeLoop`). `SendEvent` y `SendEventTo` solo encolan. Si la cola de un cliente se llena, el mensaje se descarta para ese cliente y no para los demás. Un cliente que no acepta una escritura en 2 s se retira, como antes.

Medida con `TestSendEventDoesNotWaitForStalledClient` (96 mensajes de 256 KiB, un cliente que no lee):

| Versión | Tiempo de los 96 `SendEvent` |
| --- | --- |
| Antes | 2,05 s (bloqueado hasta el plazo de escritura) |
| Después | 39 ms |

El cliente sano recibe todos los mensajes en orden, y el cliente atascado se retira.

**Límites.** No se midió el caso sin clientes atascados ni con clientes reales (TV, móvil). Un cliente que sigue el ritmo solo pierde mensajes si su cola supera 1024 mensajes o 32 MiB.

### 2. Estadísticas de caché: una medida de disco por ventana de 5 s

**Problema.** `GET /api/v1/system/cache/stats` recorre las carpetas de caché en cada consulta, con una llamada `stat` por archivo. La pantalla de Sistema la pide cada 1,5 s durante el calentamiento de miniaturas.

**Cambio.** Las medidas de disco se comparten durante 5 s y las consultas simultáneas comparten un solo recorrido (`singleflight`). Una limpieza invalida la medida al terminar, también si falla. Las medidas en vivo (memoria y progreso del calentamiento) no cambian.

Medida en esta máquina (AMD Ryzen 5 5600G, Windows, `BenchmarkCalcDirStats5000Files`): un recorrido de 5 000 archivos cuesta 6,3 ms y 10 019 asignaciones. Una consulta dentro del TTL cuesta 22 ns y no asigna memoria (`BenchmarkCachedCacheDiskStatsHit`). Durante el calentamiento, los recorridos pasan de uno cada 1,5 s a uno cada 5 s.

**Límites.** La ganancia depende del tamaño de la caché y no se midió con la biblioteca personal. Las cifras de disco pueden tener hasta 5 s de antigüedad.

## Validación

- `go build`, `go vet` y `go test -short` sobre `.`, `./internal/...` y `./codegen/...`.
- Tests nuevos: `internal/events/websocket_backpressure_test.go` y `internal/handlers/cache_stats_shared_test.go`. Benchmarks: `internal/handlers/cache_stats_bench_test.go`.
- Codegen regenerado. Solo cambian los inventarios JSON y las secciones vacías de `endpoint.types.ts` para los archivos nuevos. No hay cambios de tipos ni de endpoints.
- No se ejecutó el detector de carreras: `CGO_ENABLED=0` y no hay `gcc` en esta máquina.

## Pendiente

- Reproducción HLS real de OP-19, OP-21 y RB-20 (plan de octubre).
- Coherencia de las claves de miniaturas y storyboards de Drive al reemplazar un archivo (`backend-2026-11-10-revision.md`).
- Medir el WebSocket con clientes reales, en el caso sano y con un cliente lento.
