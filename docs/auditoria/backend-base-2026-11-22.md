# Línea base de rendimiento del backend (2026-11-22)

Medición sobre el árbol de trabajo de `apps/server` (HEAD `0a0f1e7`, con cambios sin commit). No cambia código de producción: solo se agregaron tres archivos `*_baseline_bench_test.go`.

## Entorno

- CPU AMD Ryzen 5 5600G, 6 núcleos y 12 hilos. RAM de 15,9 GB. Windows 11 Pro.
- Go 1.27.3 con `CGO_ENABLED=0` y sin `gcc`: `go test -race` no corre en esta máquina.
- ffmpeg instalado (build Gyan full).
- Ruido de fondo: Chrome, WebView2 y procesos de Claude consumían CPU durante la medición. Por eso solo se comparan fases dentro de la misma corrida.

## Método

- **Benchmarks:** `go test -run '^$' -bench . -benchmem -count=3 -benchtime=1s`. Se reporta la mediana de 3 corridas.
- **Consultas lentas:** `EXPLAIN QUERY PLAN` y tiempos (15 corridas, mediana) sobre una copia de `kamehouse.db` del perfil `kamehouse-dev`: 34 medios y 854 archivos locales. Solo lectura.
- **Latencia:** servidor compilado desde el árbol actual, apuntado a la copia, con Drive y auto-escaneo desactivados en la copia, en `127.0.0.1:43299`. Tres fases de 20 s en la misma corrida.
- **Escaneo incremental de Drive:** `POST /api/v1/drive/scan` sobre la copia, con Drive activo y el auto-escaneo apagado. Eventos WebSocket con su instante y sondas cada 100 ms durante toda la corrida.
- **Re-indexado completo:** se vació `local_file` en la copia (así el escaneo ve los 854 archivos como nuevos), el servidor arrancó sin calentamiento, y se disparó `POST /api/v1/drive/scan`. Sondas cada 100 ms; perfiles de CPU a los 10 s y a los 120 s del disparo.

## Benchmarks existentes

| Benchmark | Mediana | Asignaciones | Comentario |
|---|---|---|---|
| `LocalFilesByMediaID/indexed` | 12,4 µs | 301 | Consulta por `media_id` con índice |
| `LocalFilesByMediaID/legacy_scan` | 83 µs | 307 | Sin índice: unas 6,7 veces más lento |
| `LargeLocalFilesProjection/all_columns` (50 000 filas) | 784 ms | 5,29 M (232 MB) | Escalado lineal: unos 13 ms para 854 filas |
| `LargeLocalFilesProjection/dto_columns` (50 000 filas) | 631 ms | 4,09 M (201 MB) | 20 % menos que `all_columns` |
| `ProbePublication/full_upsert` | 280 µs | 224 | |
| `ProbePublication/probe_owned_columns` | 69 µs | 83 | Unas 4 veces más rápido (ya aplicado) |
| `PretranscodeProbe/legacy_two_processes` | 94 ms | 2 654 | |
| `PretranscodeProbe/combined` | 44 ms | 1 330 | Unas 2,1 veces más rápido (ya aplicado) |
| `PersistentBucketLoad/legacy_eager` | 3,1 ms | 52 063 | |
| `PersistentBucketLoad/lazy` | 1,6 ms | 18 061 | Unas 2 veces más rápido (ya aplicado) |
| `CreateLocalFilesBufferedPipeline` | 109 ms | 24 633 | Descubrimiento de archivos del escaneo |
| `CalcDirStats5000Files` | 8,7 ms | 10 019 | |
| `CachedCacheDiskStatsHit` | 23 ns | 0 | Caché efectiva |
| `SparseRangeSourcePolicy/playback_read_ahead` | 10,7 ms | 595 | 9 pedidos a Drive |
| `SparseRangeSourcePolicy/demand_only` | 5,8 ms | 405 | 5 pedidos |
| `ConcurrentSubtitleEpisodes` | 11,5 ms | 1 840 | 11 pedidos |
| `SiblingSubtitleEpisodes` | 1,2 ms | 1 092 | 11 pedidos |
| `NormalizeTitle` | 169 µs | 248 | |
| `NormalizeTitleParallel` | 2,6 µs | 25 | |
| `EachTaskLimit` | 158 µs | 11 | |
| `ProbeFilesScheduling/batch` | 152 µs | 11 | |
| `OwnedMediaInfoCopy` | 1,2 µs | 7 | |
| `JikanMemoryHit` | 26 ns | 0 | |
| `ScheduleSave` | 21 ns | 0 | |

## Benchmarks nuevos (esta medición)

| Benchmark | Mediana | Asignaciones | Comentario |
|---|---|---|---|
| `FuzzyMatchScoreBaseline` (por par de títulos) | 8,4 µs | 28 (1,5 KB) | OP-02 y OP-09 |
| `JaroWinklerBaseline` | 0,60 µs | 0 | |
| `BayesianResolveBaseline/catalogo_30` (por archivo) | 2,7 ms | 10 725 (307 KB) | OP-03 |
| `BayesianResolveBaseline/catalogo_300` (por archivo) | 8,4 ms | 29 372 (1,2 MB) | |
| `WithClientIDPlaylistBaseline` (2 000 segmentos) | 172 µs | 7 (100 KB) | OP-10, ya aplicado; 326 MB/s |

Lectura de los números:

- Con un catálogo de unos 30 medios, una pasada del matcher sobre 854 archivos suma unos 2,3 s de CPU, repartidos entre los núcleos del escáner. No es el cuello de botella.
- Reescribir una lista HLS de 2 000 segmentos cuesta 0,17 ms por petición. OP-10 ya está y no hace falta más trabajo ahí.
- Las optimizaciones de matching (OP-02, OP-03, OP-09) solo se justifican con una biblioteca mucho más grande.

## Consultas lentas de la traza del 9 de noviembre

| Consulta (traza) | En la traza | En la copia (mediana) | Plan |
|---|---|---|---|
| `SELECT * FROM library_episodes WHERE library_media_id = ?` (291 filas) | 678 ms | 0,88 ms | `SEARCH … idx_library_episodes_media_ep` |
| `SELECT DISTINCT library_media_id FROM local_file WHERE media_id = ? AND library_media_id > 0 LIMIT 2` | 630 ms | 0,05 ms | `SEARCH … idx_local_file_media_id` + `USE TEMP B-TREE FOR DISTINCT` |

La consulta en sí no es lo lento: el plan usa índices y el costo es de sub-milisegundo. Los 600 ms de la traza no son costo de la consulta: son esperas (pool de conexiones o locks) o carga concurrente en ese momento. En las corridas de la copia (escaneo incremental y re-indexado) no apareció ninguna consulta por encima de 500 ms.

## Latencia con ráfagas de WebSocket (copia, local)

| Fase | Peticiones | p50 | p95 | p99 | Máx. |
|---|---|---|---|---|---|
| A. Sin ráfagas | 41 652 | 0,45 ms | 0,60 ms | 0,84 ms | 14,1 ms |
| B. Con ráfagas (134 conexiones WS en 20 s, 0 fallidas) | 40 542 | 0,47 ms | 0,61 ms | 0,92 ms | 10,3 ms |
| C. Sin ráfagas (repetición) | 41 727 | 0,46 ms | 0,59 ms | 0,79 ms | 57,8 ms |

Sonda: `GET /api/v1/auth/session` sin pausas (unas 2 000 peticiones por segundo). El servidor usó unos 36 s de CPU en poco más de un minuto. Las ráfagas no mueven la latencia.

En el log de la copia, las peticiones lentas (>500 ms) durante la medición fueron los primeros `GET /api/health` tras cada arranque: 695 ms, 615 ms y 632 ms en tres arranques. Candidato: el chequeo de ffmpeg del handler de health (sin confirmar).

## Registros del desktop (10 de noviembre)

- De 10:59 a 11:16, el cliente web se conectó y desconectó cada 1–2 s.
- 11:34:15: `/api/v1/auth/session` tardó 730 ms, sin ráfaga cercana.
- 11:35:14: `/api/v1/admin/transcode-stats` tardó 705 ms, 1 s después de una conexión WebSocket.
- Otros eventos lentos: `/api/v1/library/collection` 720 ms y `/api/v1/auth/session` 1,74 s (12:36). El job `videofiles-prune` tardó 1,36 s (12:09).
- **No reproducido.** El handler de `/auth/session` no tiene demoras: sin contraseña responde `required: false` de inmediato, y el limitador de intentos no duerme. Hipótesis que quedan: CPU o disco compartidos con otras aplicaciones (hoy había procesos de WebView2 y Chrome con cientos de segundos de CPU acumulados; no sé si el 10 de noviembre pasaba lo mismo), trabajo de mantenimiento, o contención en el pool de SQLite.
- Hallazgo de configuración: en ese arranque el token de TMDB era un placeholder (`your_tmdb_bearer_token_here`) y las funciones de TMDB estaban degradadas.

## Escaneo incremental de Drive (copia, 22 de noviembre)

Corrida contra la copia del servidor: Drive activo en la copia, auto-escaneo apagado y escaneo disparado con `POST /api/v1/drive/scan`. Sondas cada 100 ms sobre `/api/v1/auth/session` y `/api/v1/library/collection` durante toda la corrida.

| Dato | Valor |
|---|---|
| Duración del escaneo (desde el disparo hasta `drive_scan_completed`) | 1,7 s |
| Fases | listado (16 carpetas, 854 archivos) → indexado (854) → fin |
| Indexados / borrados | 854 / 0 |
| Consultas lentas (>500 ms) durante el escaneo | ninguna (no se creó `slow_traces.json`) |
| Latencia durante el escaneo (8 muestras por endpoint) | p50 1,5–2,2 ms, máximo 6 ms |
| Latencia antes del escaneo (146 muestras por endpoint) | p50 1,4–2,0 ms, p99 5–8,5 ms, máximo 10 ms |
| Latencia después (146–147 muestras por endpoint) | p50 1,3–2,0 ms, máximo 75,9 ms (una muestra) |

Lectura: el escaneo fue incremental: listó Drive y actualizó la base, pero no re-analizó los archivos. Por eso fue barato. No hubo perfil de CPU de esta corrida: el perfil estaba programado a los 15 s, cuando el escaneo ya había terminado.

## Re-indexado completo de la copia (22 de noviembre)

La copia arrancó con `local_file` vacío y sin calentamiento al arrancar. Línea base de 60 s, disparo del escaneo y sondas hasta el final del calentamiento y 8 min más.

Cronología (hora del log del servidor):

| Hora | Evento |
|---|---|
| 14:09:59 | Disparo del escaneo |
| 14:10:01 | Escaneo completo: 16 carpetas, 854 archivos indexados, 0 borrados (2 s) |
| 14:10:03 | Calentamiento de miniaturas: 1 worker, 854 archivos |
| 14:10:09 | Perfil de CPU #1 (30 s) |
| 14:11:59 | Perfil de CPU #2 (30 s) |
| 14:18:26 | Calentamiento terminado: 568 generadas, 230 sin vista previa de Drive, 286 omitidas, 56 existentes (8 min 23 s) |

Latencia de la UI por ventana (ms):

| Ventana | Endpoint | Muestras | p50 | p95 | p99 | Máx. | >100 ms |
|---|---|---|---|---|---|---|---|
| A. Línea base (0–60 s) | `/auth/session` | 293 | 1,4 | 2,1 | 3,1 | 9,9 | 0 |
| A. Línea base | `/library/collection` | 293 | 1,4 | 2,2 | 8,2 | 23,3 | 0 |
| B. Escaneo (2 s, pocas muestras) | `/auth/session` | 10 | 1,7 | 2,0 | 2,0 | 2,0 | 0 |
| B. Escaneo | `/library/collection` | 9 | 1,9 | 2,4 | 2,4 | 2,4 | 0 |
| C. Calentamiento de miniaturas (503 s) | `/auth/session` | 2 454 | 1,2 | 1,7 | 2,2 | 23,0 | 0 |
| C. Calentamiento | `/library/collection` | 2 454 | 1,8 | 2,4 | 3,0 | 5,8 | 0 |
| D. Después (≈ 12,5 min) | `/auth/session` | 3 678 | 1,1 | 1,6 | 2,0 | 24,6 | 0 |
| D. Después | `/library/collection` | 3 678 | 1,6 | 2,3 | 2,7 | 55,7 | 0 |

Hallazgos:

- **No hubo contención.** Durante los 8 min del calentamiento el peor valor fue 23 ms en `/auth/session`, y ninguna muestra pasó de 100 ms ni de 500 ms.
- **La carga de CPU fue baja.** Los perfiles registraron 430 ms y 300 ms de CPU en 30 s (≈1 % de un núcleo). Gran parte del tiempo se fue en llamadas al sistema de Windows (`runtime.cgocall`, 30–46 %, I/O hacia Drive) y en escribir logs (`zerolog`, ≈37 % del primer perfil).
- **El monitor perdió los eventos de Drive.** El servidor cerró el WebSocket del monitor a los 60 s exactos (14:09:59), porque el monitor no manda ping (los clientes reales mandan cada 25 s). Por eso el resumen marca el escaneo como "no terminó" aunque terminó a los 2 s: su rótulo "escaneo" abarca en realidad 13 minutos de sondeo. Las ventanas de esta tabla se reconstruyeron con la hora del log.
- **El muestreo continuo de CPU no dejó su CSV.** No investigué por qué; solo quedan los dos perfiles.
- Según el log, el calentamiento generó 568 miniaturas de vistas previas de Drive. No medí los bytes exactos descargados.

Conclusión: con 854 archivos en Drive, ni el re-indexado completo ni el calentamiento posterior reproducen las latencias de 700 ms de noviembre. En este equipo el calentamiento de miniaturas es sobre todo I/O y de bajo CPU.

## Límites de esta medición

- Sin `-race` (no hay `gcc`).
- El escaneo incremental fue de 1,7 s, sin re-analizar archivos. El re-indexado completo sí, pero sin eventos de Drive en el monitor (desconexión a los 60 s sin ping) y sin CSV de CPU continuo.
- Los perfiles de pprof disponibles son heap, allocs, goroutine y CPU. No hay perfil de bloqueo ni de mutex.
- Tres repeticiones por benchmark: alcanza para órdenes de magnitud, no para diferencias menores de 5–10 %.
- La copia no reproduce el uso del escritorio (otras apps, navegación real, reproducción de video). Eso es lo que falta medir.

## Cambios aplicados al backend (22 de noviembre, sin commit)

Se aplicaron las mejoras que la medición respaldó. No se tocó el matching, el fuzzy ni el HLS.

- **Chequeo de ffmpeg de `/api/health`** (`internal/util/ffmpegutil`): el estado ya no se consulta con el lock del gestor tomado; ffmpeg y ffprobe se consultan en paralelo; las consultas concurrentes en frío del mismo binario comparten un solo proceso `-version`; las versiones se guardan en `ffmpeg-versions.json` del directorio de caché y se reutilizan mientras el binario no cambie (tamaño y fecha). Medido en la copia: el chequeo de ffmpeg bajó de ~500 ms a 14 ms después de reiniciar.
- **Chequeo de TMDB de `/api/health`** (`internal/handlers/health.go`): el resultado "alcanzable" se reutiliza 5 minutos (antes se repetía cada 30 s con una llamada de red de ~0,5 s); un fallo se reintenta cada 30 s.
- **Reserva de la caché de bloques de Drive** (`internal/drive/blockcache.go`): configurable con `KAMEHOUSE_DRIVE_CACHE_RESERVE_MB` (en MB; `0` desactiva la reserva). Sin la variable sigue siendo 10 GiB.

Medición del primer `/api/health` tras arrancar, en la copia: 801 y 518 ms con el binario previo; 731, 541 y 523 ms con la versión final. El primer health no bajó de medio segundo porque ahora lo que espera es el chequeo de TMDB (llamada de red de ~497 ms), no ffmpeg.

Tests nuevos: concurrencia del estado de ffmpeg, persistencia entre reinicios, reserva configurable y caché de TMDB. `go vet ./...` y `go test ./... -short` pasan (44 paquetes).

## Próximos pasos

1. Medir en el escritorio real con uso normal: registrar latencias de `/auth/session` y de la pantalla de inicio, junto con la CPU y los procesos de la máquina. Es la forma de buscar el problema de noviembre; la copia no lo reprodujo.
2. Si aparece un episodio de latencia alta en ese registro, medir bloqueos y mutex solo durante ese episodio, sin dejarlos activos.
3. Calentar el chequeo de TMDB al arrancar, en segundo plano (como ya se hace con ffmpeg), para que el primer `/api/health` no espere la red.
4. No tocar matcher, fuzzy ni HLS por ahora: a la escala actual cuestan milisegundos.
5. Agregar CI con `go vet` y `go test -short`, y `-race` donde haya `gcc`.
6. Revisar el pool de SQLite y `PRAGMA optimize` solo si el registro del punto 1 muestra esperas en la base.

## Archivos

- Benchmarks nuevos (sin commit): `apps/server/internal/library/scanner/fuzzy_baseline_bench_test.go`, `apps/server/internal/library/scanner/matcher_baseline_bench_test.go` y `apps/server/internal/mediastream/hls_baseline_bench_test.go`.
- Salida completa de los benchmarks, consultas y copia de trabajo: en el scratchpad de la sesión (`bench/baseline-bench.txt`, `medicion/`, `scan-real/`, `scan-reindex/`).
