# KameHouse en Oracle Cloud Always Free

Despliegue de KameHouse en una VM ARM64 de Oracle Cloud (2 OCPU, 12 GB). Especificación y motivos: [docs/despliegue/oracle-always-free.md](../../docs/despliegue/oracle-always-free.md).

Este README cubre lo que se hace en la VM. Antes, en la consola de Oracle: crear la instancia `VM.Standard.A1.Flex` con Ubuntu 24.04 ARM64 y abrir los puertos 80 y 443 en la lista de seguridad de la VCN.

## 1. Preparar la VM

```bash
sudo apt-get update
sudo apt-get install -y docker.io docker-compose-v2 git
sudo usermod -aG docker "$USER"   # cerrar sesión y volver a entrar
```

Ubuntu de Oracle trae reglas de iptables que bloquean el tráfico entrante. Abrir 80 y 443 y guardarlas:

```bash
sudo iptables -I INPUT -p tcp -m multiport --dports 80,443 -j ACCEPT
sudo apt-get install -y iptables-persistent
sudo netfilter-persistent save
```

## 2. Configurar

```bash
git clone <URL-del-repositorio> kamehouse
cd kamehouse/deploy/oracle
cp .env.example .env
openssl rand -base64 32   # copiar la salida en KAMEHOUSE_SECRET_KEY dentro de .env
nano .env                 # dominio, contraseña (12+ caracteres), KAMEHOUSE_SECRET_KEY y credenciales de Google Drive
```

`.env` no va a git. Contiene la contraseña del servidor, `KAMEHOUSE_SECRET_KEY` y los secretos de Google.

- `KAMEHOUSE_SECRET_KEY` es **obligatoria en modo nube** (32 bytes en base64; sin ella el contenedor aborta el arranque) y cifra en reposo `client_secret` y `refresh_token` en SQLite con AES-256-GCM.
- Guarda una copia de `KAMEHOUSE_SECRET_KEY` en tu gestor de contraseñas fuera de la VM: perderla o rotarla obliga a reconectar Google Drive (si la restauras antes de reconectar o cambiar credenciales, los tokens guardados siguen siendo recuperables).

## 3. Arrancar

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f kamehouse   # esperar a "modo nube activo"
```

Si el servidor no arranca, el log dice qué variable falta o es inválida. Las comprobaciones de arranque están en `apps/server/internal/core/cloud_mode.go`.

Verificar desde fuera de la VM:

```bash
curl -fsS https://<dominio>/api/health
```

## 4. Google Drive

En Google Cloud Console, el cliente OAuth debe tener esta URI de redirección autorizada:

```
https://<dominio>/api/v1/drive/callback
```

Publicar la app en modo **Producción**. En modo Testing, Google caduca el refresh token a los 7 días.

## 5. Actualizar

```bash
cd kamehouse && git pull
cd deploy/oracle && docker compose up -d --build
```

Los datos están en el volumen `kamehouse-data` y sobreviven a las actualizaciones.

## Pendiente

- Respaldo de la base de datos (SQLite) fuera de la VM. Sin respaldo, la recuperación de una instancia inactiva o un fallo de disco se lleva los datos.
- Confirmar con Oracle Support si la cuenta de pago evita la recuperación de instancias inactivas.
