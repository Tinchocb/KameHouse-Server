# Segunda pasada del backend — 19 de noviembre de 2026

Alcance: `apps/server`, sobre el commit `0f0f0e3`. Revisa los pendientes que dejaron las auditorías de octubre y noviembre y busca fallos nuevos en rutas de archivo y de SQL.

## Resultado

- **Corregido (DM-14):** quedaban la entrada `POST /api/v1/drive/callback` en `sensitiveMethodRoutes` y su caso de test. La ruta ya no existe: `routes_drive.go` solo registra `GET /callback`. Se quitan ambos, y `TestIsRestrictedWrite` cubre ahora el caso: el `POST` sigue cerrado a este equipo.
- **Sin cambio de acceso:** `isSensitiveEndpoint` solo se consulta junto con `isRestrictedWrite` (`server_auth_middleware.go`, cerca de la línea 235). Cualquier escritura fuera de `lanWriteRoutes` ya queda restringida a este equipo.
- **Sin cambios, con ventana conocida:** coherencia de miniaturas y storyboards de Drive (sección siguiente).

## Coherencia de miniaturas y storyboards de Drive

Pendiente desde `backend-2026-11-10-revision.md`. Esto se verificó en el código:

- La miniatura de Drive usa la clave `driveThumbnailHash(fileID, FileModTime)`. `FileModTime` sale de la fila de la base de datos, es decir, del último escaneo. La imagen la entrega la API de Drive (`GetThumbnail`).
- El storyboard usa `FileSize` y `FileModTime` de esa fila como clave, pero sus fotogramas se generan con la revisión actual: `driveInputURL` llama a `refreshDriveRevision` antes de armar la URL.
- El indexador (`IndexDriveFiles`) actualiza `file_size` y `file_mod_time` en cada escaneo, así que el desfase no es permanente.
- El escaneo automático corre cada `ScanIntervalMinutes`: 60 por defecto, entre 15 y 1440.
- La reproducción comprueba la revisión cada 5 s (`driveRevisionTTL`).

Consecuencia: tras reemplazar un archivo en Drive, la miniatura y el storyboard anteriores pueden seguir apareciendo hasta el siguiente escaneo, mientras el archivo ya se reproduce en su versión nueva. Con los ajustes por defecto, la ventana es de hasta 60 minutos.

No se cambió por dos motivos:

- Consultar la revisión en cada miniatura añadiría una petición de metadatos por archivo y por visita a la cuadrícula, con coste en cuota y latencia.
- Actualizar `file_mod_time` desde la reproducción tampoco sirve: el escáner compara tamaño y fecha con la base de datos (`discovery.go:160`) y daría por sin cambios una fila cuyos datos técnicos son de la versión anterior.

Para cerrar la ventana hay dos opciones:

1. Guardar la revisión de previsualización en una columna propia, comparada con la revisión del reproductor, sin tocar los campos del escáner.
2. Lanzar un escaneo puntual del archivo cuando la reproducción detecta una revisión nueva.

## Barrido de rutas y SQL: sin hallazgos

- `music/stream`: solo nombres planos, enlaces simbólicos resueltos y comprobación de la carpeta antes de servir.
- `video-thumbnail` y `video-storyboard`: la ruta debe estar bajo una carpeta de biblioteca antes de tocar el disco.
- Solicitud de reproducción (`handlers/mediastream.go`): deny-by-default. Sin carpetas de biblioteca responde 503 y fuera de ellas 403, antes de cualquier `Stat`.
- `extsubs`: la ruta de caché sale de un hash; el texto del cliente nunca forma parte de una ruta.
- `drive/play`: el ID se valida con `drive.ValidFileID`.
- SQL con concatenación: solo `DROP INDEX` en `db_migrations.go`, con una lista fija de nombres.

## No revisado en esta pasada

- Reproducción HLS (OP-19, OP-21, RB-20): requiere medios reales.
- WebSocket con clientes reales (TV y móvil).
- Detector de carreras: no hay `gcc` y `CGO_ENABLED=0`.
- Biblioteca personal y Drive real.

## Validación

- `gofmt -l internal/handlers`: sin salida.
- `go build ./...` y `go vet ./internal/handlers`: sin salida.
- `TestIsSensitiveEndpointByMethod` y `TestIsRestrictedWrite`: pasan.
- `go test -short -count=1 ./internal/handlers`: pasa.
- Codegen regenerado: sin cambios en `apps/server/codegen` ni en `apps/web/src/api/generated`.
