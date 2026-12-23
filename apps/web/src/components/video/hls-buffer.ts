/**
 * Detecta si existe un pequeño hueco inicial entre el inicio de reproducción (0..0.1s)
 * y el primer rango bufferizado (< 0.5s), común en remuxes/transcodes HLS con keyframes desplazados.
 */
export function hasStartupGap(video: Pick<HTMLVideoElement, "currentTime" | "buffered">): boolean {
    if (video.currentTime < 0 || video.currentTime > 0.1 || !video.buffered.length) return false

    const start = video.buffered.start(0)
    return start > video.currentTime && start < 0.5 && video.buffered.end(0) > start + 0.05
}
