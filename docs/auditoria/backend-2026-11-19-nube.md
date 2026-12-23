# Preparación del backend para la nube — 19 de noviembre de 2026

Alcance: `apps/server`. Objetivo: que KameHouse funcione en un servidor en la nube, sin depender de una PC encendida, y se use desde navegador, TV y móvil.

## Resumen

El backend se diseñó para una PC o una red local de confianza. Hay tres bloqueadores de seguridad, varios puntos de configuración que hoy dan error en silencio y algunos ajustes de recursos que fallan dentro de un contenedor. La base sirve: la web va embebida en el binario, el cierre con SIGTERM ordenado, Drive ya es una fuente de biblioteca sin disco local y casi todo lo que hace falta en la nube ya tiene variable de entorno.

## Bloqueadores de seguridad

**S1. La confianza por loopback se rompe detrás de un proxy en la misma máquina.**
La mayoría de las exenciones usan `RemoteAddr` (la IP del socket). Con un proxy inverso (Caddy, Nginx) en el mismo servidor, toda petición llega desde `127.0.0.1` y parece local:

- `isLoopbackRequest` (`server_auth_middleware.go:125`) decide los endpoints restringidos cuando no hay contraseña (`:231-236`).
- `HandleShutdown` (`status.go:552-559`) comprueba la IP igual.
- La API se salta el límite de peticiones para loopback (`routes.go:77`).
- La exploración de carpetas de música queda libre para loopback (`music.go:43`).

Impacto sin contraseña: cualquiera que llegue al proxy puede apagar el servidor, cambiar ajustes, borrar archivos de la biblioteca (según el comentario de la lista de rutas sensibles, `server_auth_middleware.go:140`), instalar ffmpeg o explorar carpetas. La lista de bloqueo de directorios (`util/fs.go:119`) cubre `/etc`, `/root`, `/usr` y `/var`, pero no `/app` ni `/data`, que son las rutas típicas de un contenedor.

Impacto con contraseña: cualquier usuario autenticado pasa a tener el trato de "este equipo" en la exploración de carpetas, y el límite de peticiones no se aplica. El límite de intentos de contraseña también se cuenta por la IP del socket (`routes.go:92`): con un proxy local, todos los clientes comparten un único cubo, así que quien falle contraseñas bloquea a todos los demás.

**S2. Escuchar en `0.0.0.0` sin contraseña no se bloquea.**
`main.go:116` solo añade orígenes de CORS para la red local. No hay ninguna comprobación que exija contraseña. Sin proxy, la mayoría de endpoints quedan abiertos a Internet.

**S3. Secretos en claro en la base de datos.**
`client_secret` y `refresh_token` de Drive se guardan como columnas (`database/models/models.go:357-358`). `secrets.go` solo enmascara la salida; no hay cifrado en el código. Quien copie el volumen de datos obtiene acceso a Drive.

## Configuración que falla en silencio

- **Puerto.** Solo se lee `KAMEHOUSE_PORT` (`main.go:48`); las plataformas inyectan `PORT`, que nadie lee. Si el puerto está ocupado, el servidor cae a un puerto efímero (`main.go:227-242`) con un aviso en el log, y el proxy apunta a un puerto que no escucha.
- **Host.** Por defecto escucha en `127.0.0.1` (`main.go:61`). En la nube hace falta `KAMEHOUSE_HOST=0.0.0.0`.
- **CORS y escrituras desde el navegador.** Una escritura desde un dominio público devuelve 403 `CROSS_ORIGIN_WRITE_BLOCKED` si el dominio no está en `KAMEHOUSE_CORS_ALLOWED_ORIGINS` (`cross_origin_guard.go:55-69`, `config.go:394-402`). Sin esa variable, la web no puede guardar nada.
- **OAuth de Drive.** La URI de redirección sale del `Host` y de `X-Forwarded-Proto` (`drive.go:47-52`). Si el proxy no pasa el protocolo, la URI no coincide con la registrada en Google.

## Despliegue

- No hay Dockerfile ni plantilla de despliegue en git. El release de escritorio ya hace `pnpm build:web` y `pnpm build:server` (`.github/workflows/desktop-release.yml:33-35`); la imagen debe repetir esos pasos.
- ffmpeg y ffprobe se descargan en tiempo de ejecución en Linux (`util/ffmpegutil/downloader.go:180`). La descarga verifica SHA-256 con hashes fijados, pero en un contenedor efímero se repetiría en cada despliegue. Lo correcto es que vengan en la imagen; fpcalc para la detección de saltos debe venir igual.
- Hay funciones de escritorio que en la nube no tienen sentido: selector de carpetas del servidor (`directory-selector`), apertura en el explorador, modo sidecar del escritorio (`KAMEHOUSE_DESKTOP_PARENT_PID`, `websocket.go:212`).
- Las respuestas HLS no tienen tiempo límite de escritura (`main.go:131`), así que el proxy debe permitir respuestas largas.

## Recursos dentro de un contenedor

- **Caché de bloques de Drive.** Reserva fija de 10 GiB de disco libre (`drive/blockcache.go:66`, `trimForAdmission`). En un disco pequeño la caché no guarda nada.
- **Presupuesto de recursos.** Calculado con la memoria del host (`util/resourcebudget/profile.go:43-54`, `mem.VirtualMemory`). Dentro de un contenedor con límite de memoria, sobreestima la capacidad.
- **CPU.** `runtime.NumCPU()` aparece en unos diez puntos de los pools de escaneo, probado y miniaturas. Dentro de un contenedor con cuota de CPU devuelve los CPUs del host. `runtime.GOMAXPROCS(0)` sí respeta la cuota desde Go 1.25, y el módulo usa Go 1.26.
- **Estado en memoria.** Conexiones WebSocket, sesiones de reproducción, cachés, límites de peticiones y `singleflight` viven en el proceso. Hay que ejecutar una sola réplica y no usar plataformas que apagan el servicio cuando no hay tráfico.
- **Cierre.** La limpieza puede tardar hasta 45 s (`main.go:73`). Docker mata el proceso a los 10 s por defecto, así que el tiempo de parada del contenedor hay que ajustarlo.

## Lo que ya sirve

- La web va embebida (`//go:embed all:web`, `main.go:25`): una sola imagen sirve la interfaz y la API, en el mismo origen.
- Variables de entorno para datos (`KAMEHOUSE_DATA_DIR`), caché, CORS, TMDB y credenciales de Drive (`KAMEHOUSE_GOOGLE_DRIVE_CLIENT_ID/SECRET`).
- Cierre ordenado con SIGTERM (`main.go:33`, `srv.Shutdown`).
- Health checks: `/api/health` y `/api/v1/status`.
- Biblioteca desde Drive (`gdrive://`) con caché de bloques; no depende del disco local.

## Plan propuesto

1. **Modo nube** (`KAMEHOUSE_MODE=cloud`). Exige contraseña y se niega a arrancar sin ella si no escucha en loopback. Quita las exenciones de loopback en ese modo (S1). Toma la IP del cliente de `X-Forwarded-For` solo de proxies de confianza (`KAMEHOUSE_TRUSTED_PROXIES`). Lee `PORT` y falla si el puerto está ocupado, en lugar de caer a uno efímero. Desactiva las funciones de escritorio. Pruebas: arranque rechazado sin contraseña; con proxy simulado desde loopback, los endpoints restringidos responden 403.
2. **Imagen y despliegue.** Dockerfile de varias fases (`pnpm build:web`, `pnpm build:server`, imagen final con ffmpeg, ffprobe y fpcalc). Volumen para `KAMEHOUSE_DATA_DIR`. Health check en `/api/health`. Tiempo de parada ajustado. Plantilla para la plataforma elegida.
3. **Recursos.** Reserva de disco de la caché de bloques configurable (absoluta o porcentaje). `GOMAXPROCS(0)` en lugar de `NumCPU` en los pools. Presupuesto de recursos con el límite de memoria del cgroup o una variable de entorno.
4. **Secretos y OAuth.** Cifrado de `refresh_token` y `client_secret` con una clave de entorno (S3). `KAMEHOUSE_PUBLIC_URL` para construir la URI de redirección de Drive.
5. **Prueba de humo en nube.** Conexión de Drive, reproducción desde TV y móvil, reinicio y redeploy con el volumen intacto, y consumo de CPU y memoria en el plan elegido.

## Decisiones pendientes

- **Plataforma.** Un VM propio con Docker y Caddy, o un PaaS (Fly.io, Railway, Render). Cambia el paso 2 y cómo se configura el proxy de confianza.
- **Usuarios.** Hoy hay una contraseña para el servidor y una sola cuenta local (`localAccountID = 1`, `handlers/identity.go:11`). El middleware que pondría `user_id` por petición todavía no existe (`identity.go:13-22`). Si la nube va a servir a varias personas, hace falta autenticación por usuario, y eso es un cambio grande.
- **Transcodificación y pretranscode.** Consumen CPU y disco. En la nube conviene dejar la pretranscodificación apagada por defecto y decidir cuánta transcodificación se permite.
