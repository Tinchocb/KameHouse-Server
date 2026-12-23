# Despliegue en Oracle Cloud Always Free — especificación

Fecha: 19 de noviembre de 2026. Estado: implementado en el servidor y en los artefactos de despliegue (`apps/server/Dockerfile`, `deploy/oracle/`). Pendiente la prueba en la VM de Oracle. Runbook: [deploy/oracle/README.md](../../deploy/oracle/README.md).

## Decisiones

- **Plataforma:** Oracle Cloud Always Free, instancia `VM.Standard.A1.Flex` (ARM64) con 2 OCPU, 12 GB de RAM, Ubuntu 24.04 ARM. Región de Sudamérica si hay capacidad. La región de origen no se puede cambiar después.
- **Contenedores:** Docker Compose con dos servicios: `kamehouse` (imagen propia) y `caddy` (HTTPS automático con Let's Encrypt).
- **Red:** una red Docker interna con subred fija `172.28.0.0/16`. Solo Caddy publica los puertos 80 y 443; KameHouse no publica nada al host.
- **Dominio:** DuckDNS (gratis) o dominio propio. HTTPS obligatorio.
- **Biblioteca:** Google Drive (`gdrive://`). En la nube no hay carpetas locales.
- **Datos:** un volumen `/data` con SQLite, configuración, caché y logs, en el disco de la VM. Respaldo periódico de la base de datos fuera de la VM (destino por elegir).
- **Acceso:** contraseña del servidor obligatoria, de 12 caracteres o más, en un archivo `.env` que no va a git.
- **Drive OAuth:** la app de Google en modo Producción. En modo Testing, Google caduca el refresh token a los 7 días.

## Variables de entorno

| Variable | Obligatoria en nube | Ejemplo | Función |
|---|---|---|---|
| `KAMEHOUSE_MODE` | sí | `cloud` | Activa el modo nube. Sin ella, el comportamiento es el de siempre. |
| `KAMEHOUSE_PUBLIC_URL` | sí | `https://kamehouse.duckdns.org` | Origen permitido para escrituras y CORS; base del redirect OAuth de Drive. |
| `KAMEHOUSE_TRUSTED_PROXIES` | sí | `172.28.0.0/16` | Proxies cuya cabecera `X-Forwarded-For` se acepta. |
| `KAMEHOUSE_SERVER_PASSWORD` | sí | (secreta) | Contraseña del servidor, 12 caracteres o más. |
| `KAMEHOUSE_SECRET_KEY` | sí | (`openssl rand -base64 32`) | Clave de 32 bytes en base64 para cifrar en reposo `client_secret` y `refresh_token` de Drive (AES-256-GCM). |
| `KAMEHOUSE_DATA_DIR` | sí | `/data` | Carpeta de datos; absoluta. |
| `KAMEHOUSE_HOST` | sí | `0.0.0.0` | Interfaz de escucha dentro del contenedor. |
| `KAMEHOUSE_PORT` | no | `43211` | Puerto de escucha (por defecto 43211). |
| `KAMEHOUSE_ENV` | recomendada | `production` | Quita los orígenes de desarrollo. |
| `KAMEHOUSE_GOOGLE_DRIVE_CLIENT_ID` / `_SECRET` | sí, para Drive | (secretas) | Credenciales OAuth de Google. |
| `KAMEHOUSE_TMDB_TOKEN` | recomendada | (secreta) | Metadatos de TMDB. |

## Qué cambia en modo nube

1. **Arranque con validación.** No arranca si falta la contraseña o tiene menos de 12 caracteres, si falta `KAMEHOUSE_SECRET_KEY` o no codifica exactamente 32 bytes en base64 estándar, si `KAMEHOUSE_PUBLIC_URL` no es una URL `https://` válida, si `KAMEHOUSE_TRUSTED_PROXIES` está vacía o tiene un CIDR inválido, o si `KAMEHOUSE_DATA_DIR` no está definida o no es absoluta.
2. **IP del cliente.** La IP sale de `X-Forwarded-For` solo cuando el socket que la envía es un proxy de confianza. Si no lo es, la IP es la del socket. Ni loopback ni redes privadas se consideran de confianza por defecto.
3. **Sin privilegios por loopback.** El límite de peticiones, la exploración de carpetas de música, la guardia de origen y el origen del WebSocket no tratan una conexión de loopback como local. Detrás de Caddy, todas las peticiones llegan desde loopback o desde la red Docker, así que esa exención dejaría a cualquiera con privilegios locales.
4. **Funciones de escritorio desactivadas.** Apagado remoto (`/api/v1/shutdown`), selector de carpetas (`/api/v1/directory-selector`) e instalación manual de ffmpeg (`/api/v1/mediastream/ffmpeg/install`) devuelven 404 y no se registran. La auto-descarga de `ffmpeg`/`ffprobe` en el arranque también queda desactivada (los binarios vienen en la imagen del contenedor).
5. **Puerto fijo.** Si el puerto está ocupado, el servidor falla. No cae a un puerto efímero, porque el proxy apunta a un puerto concreto.
6. **Orígenes.** No se añaden orígenes de desarrollo, ni direcciones locales de escucha (`0.0.0.0`, `localhost`, `127.0.0.1`), ni IPs de LAN aunque se configure `KAMEHOUSE_ALLOW_LAN`. El único origen web propio permitido es `KAMEHOUSE_PUBLIC_URL` (además de los orígenes de apps nativas Tauri/TV protegidos por contraseña).
7. **OAuth de Drive.** El redirect se construye como `KAMEHOUSE_PUBLIC_URL` + `/api/v1/drive/callback`, sin depender de la cabecera `Host` ni de `X-Forwarded-Proto`.
8. **Cifrado en reposo de secretos de Drive.** `client_secret` y `refresh_token` se guardan en SQLite cifrados con AES-256-GCM (`enc:v1:...`) usando `KAMEHOUSE_SECRET_KEY`. Si la clave cambia o falta, el servidor degrada esos campos a vacío en memoria sin sobrescribir el texto cifrado salvo desconexión o reemplazo explícito; perder o rotar definitivamente la clave exige volver a conectar Google Drive.

Sin `KAMEHOUSE_MODE=cloud`, ninguno de estos cambios se aplica. La suite de pruebas existente debe seguir pasando sin cambios.

## Fuera de esta fase

- Reserva de disco configurable en la caché de bloques de Drive (en discos pequeños no guarda nada).
- `GOMAXPROCS` en lugar de `NumCPU` en los pools, y presupuesto de recursos con el límite de memoria del contenedor.
- Varios usuarios: hoy hay una sola cuenta local.

Estos puntos van en una segunda fase, después de la prueba en la VM real.

## Imagen y compilación

- Etapa 1, web: `pnpm install --frozen-lockfile` y `pnpm --filter kamehouse-web build`, que genera `apps/web/out`.
- Etapa 2, servidor: copiar `apps/web/out` a `apps/server/web` (la web va embebida con `//go:embed all:web`) y compilar con `CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath`. El driver de SQLite es Go puro.
- Etapa 3, ejecución: Ubuntu 24.04 con `ffmpeg`, `ffprobe` y `fpcalc` (paquete `libchromaprint-tools`). Usuario sin privilegios, volumen en `/data`, `HEALTHCHECK` contra `/api/health`.

## Pasos manuales (los hace la persona titular de la cuenta)

1. Crear la cuenta de Oracle Cloud. Pide un método de pago para verificarla (no comprobado en esta sesión). Elegir región de Sudamérica.
2. Crear la instancia `VM.Standard.A1.Flex` con 2 OCPU, 12 GB y Ubuntu 24.04 ARM64. El volumen de arranque y los datos comparten 200 GB gratuitos.
3. Abrir los puertos 80 y 443 en la lista de seguridad de la VCN **y** en el firewall del sistema. La imagen de Ubuntu de Oracle trae reglas de iptables que bloquean el tráfico.
4. Crear el subdominio en DuckDNS apuntando a la IP pública de la VM.
5. Instalar Docker y Docker Compose. Crear `.env` con las variables de arriba (generando `KAMEHOUSE_SECRET_KEY` con `openssl rand -base64 32` y guardando copia fuera de la VM). No subirlo a git.
6. En Google Cloud Console, crear credenciales OAuth tipo "Aplicación web" con la URI de redirección `https://<dominio>/api/v1/drive/callback` y publicar la app en Producción.
7. Escribir a soporte de Oracle para confirmar por escrito si la cuenta de pago evita la recuperación de instancias inactivas.
8. Revisar la política de uso de Oracle antes de servir video en streaming. No pude consultarla (la página devolvió 403).

## Criterios de aceptación

- Con variables válidas, el servidor arranca. Con cada variable inválida, falla con un mensaje claro (pruebas automatizadas).
- `https://<dominio>/api/health` responde 200.
- Sin contraseña, el servidor no arranca. Con contraseña, un endpoint restringido sin token responde 401.
- Una escritura desde el dominio público no devuelve 403 `CROSS_ORIGIN_WRITE_BLOCKED`.
- Google Drive conecta con el redirect correcto, un episodio se reproduce desde Drive y se ve su miniatura.
- Tras reiniciar la VM, el servicio vuelve y los datos de `/data` siguen ahí.
- Se miden CPU y RAM en reposo y durante una reproducción, para decidir si la VM aguanta.

## Riesgos abiertos

- Recuperación de instancias inactivas: si durante 7 días el percentil 95 de CPU, red y memoria están por debajo del 20 %, Oracle puede recuperarla.
- Capacidad ARM en la región elegida.
- Política de uso de Oracle: sin verificar.
- Google limita a 100 refresh tokens por cuenta y cliente; al pasar el límite, el token más antiguo se invalida sin aviso.
