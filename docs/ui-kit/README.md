# UI Kit del tema Minimalista (snapshot histórico congelado)

> **Estado:** [minimalista.html](minimalista.html) se conserva únicamente como **snapshot histórico congelado** generado a fines de octubre de 2026. Sus scripts generadores (`build-minimalist-kit.mjs`, `rsbuild.minimalist-kit.config.ts`) y el directorio fuente `apps/web/src/ui-kit/` ya no existen en el repositorio, por lo que el archivo no se regenera ni refleja los cambios posteriores del cierre del 11 de noviembre de 2026 (modo plano definitivo, franja de navegación unificada y limpieza de controles).
>
> Para la especificación y los estilos vigentes, consultá [TEMA-MINIMALISTA.md](../TEMA-MINIMALISTA.md) y [classic-minimalist.css](../../apps/web/src/styles/themes/classic-minimalist.css).

## Qué contiene este snapshot

Abrí [minimalista.html](minimalista.html) en un navegador para consultar la biblioteca interactiva portable que documentó la iteración de octubre de 2026 (con scripts, estilos, fuentes y arte incrustados):

- Botones primario, secundario, discreto e icono; estados deshabilitado y cargando.
- Simulación de entrega a mpv con bloqueo de clics repetidos, éxito, error y reintento.
- TextInput, campo técnico, buscador expandible y texto con contador.
- Filtros, OsSelect, selector nativo estilizado, OsToggle, RangeSlider y una línea de tiempo por segmentos.
- Tarjetas de saga y película con arte local.
- Composiciones de Acciones rápidas y Más opciones con Popover y MenuButton.
- Inspector plegable con recetas React, reglas extraídas del CSS de aquella iteración y tokens copiables.

El menú **Entorno** cambia el ancho del iframe de la muestra, la transparencia y el movimiento. En el buscador, Ctrl/Cmd+K abre la muestra; el atajo `/` está desactivado inicialmente y puede habilitarse. Los atajos se limitan al ejemplo del buscador y `/` no intercepta campos editables.

## Datos y límites del archivo congelado

La biblioteca funciona sin conexión al backend. La búsqueda recibe datos de prueba en un QueryClient sin conexión. La versión portable incluye una política que bloquea las conexiones de red. Ninguna acción abre mpv, reproduce medios o cambia ajustes del servidor.

El CSS embebido en el inspector refleja el estado del tema al momento de congelar el snapshot y depende del marcado del componente, de `globals.css` y de las utilidades del proyecto; no es una hoja autónoma para cualquier HTML ni sustituye a los archivos vigentes del tema.

## Fuentes vigentes del tema

- [Contrato y especificación del tema](../TEMA-MINIMALISTA.md).
- [Punto de entrada CSS del tema](../../apps/web/src/styles/themes/classic-minimalist.css) y hojas modulares en `apps/web/src/styles/themes/classic-minimalist/`.
- [Guardas automatizadas del contrato](../../apps/web/src/styles/themes/classic-minimalist.guard.test.ts) y [regresiones del tema](../../apps/web/src/styles/themes/classic-minimalist-regression.test.tsx).

## Validación histórica del snapshot

El 27 de octubre de 2026 se comprobó la apertura directa del HTML en Chrome sin conexión: 21 ejemplos y 50 combinaciones de componente y estado, sin errores de JavaScript ni solicitudes HTTP. Se revisaron anchos de 320, 390, 736, 1024 y 1280 px, sin desbordamientos horizontales.

También se probaron selección, sliders por teclado, búsqueda con Ctrl/Cmd+K y `/`, copia de código, transparencia reducida, reducción de movimiento y simulación de mpv con error y reintento. La validación vigente del producto y las suites automatizadas se detallan en [TEMA-MINIMALISTA.md](../TEMA-MINIMALISTA.md).
