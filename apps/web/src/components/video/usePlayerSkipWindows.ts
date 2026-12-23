'use no memo'
import { useEffect, useMemo } from "react"
import { useShallow } from "zustand/react/shallow"
import { useAniSkipTimes } from "@/api/hooks/aniskip.hooks"
import { useSkipTimesStore } from "@/lib/store"
import { isRecapChapter, isValidEndingWindow, isValidOpeningWindow, resolveEdWindow, resolveOpWindow, resolvePreviewWindow, resolveRecapWindow, shouldAutoSkip, shouldAutoSkipOutro } from "./skip-windows"
import type { Chapter, SkipWindow } from "./skip-windows"
import { useDriveTitleCard } from "./useDriveTitleCard"

interface UsePlayerSkipWindowsProps {
    malId?: number | null
    mediaId?: number | null
    episodeNumber?: number
    duration: number
    chapters: Chapter[]
    mediaFormat?: string | null
    /** Ruta gdrive:// del episodio: habilita buscar el resumen por la placa del título. */
    drivePath?: string
}

/**
 * Ventanas de intro y outro del episodio (AniSkip → capítulos del archivo →
 * caché de la serie) y aprendizaje: lo resuelto se guarda en la caché para que
 * los demás episodios de la serie lo usen aunque AniSkip no los conozca.
 *
 * El resumen sale de un capítulo, de AniSkip o, en archivos de Drive, de la placa del
 * título que marcan los subtítulos ASS (el tramo entre el fin del opening y la placa).
 */
export function usePlayerSkipWindows({ malId, mediaId, episodeNumber, duration, chapters, mediaFormat, drivePath }: UsePlayerSkipWindowsProps) {
    const { seriesSkipTimes, saveSeriesSkipTimes } = useSkipTimesStore(
        useShallow(state => ({
            seriesSkipTimes: state.seriesSkipTimes,
            saveSeriesSkipTimes: state.saveSeriesSkipTimes,
        }))
    )

    const { data: skipTimes, isLoading: skipTimesLoading } = useAniSkipTimes({
        malId: malId ?? null,
        episodeNumber: episodeNumber ?? null,
        episodeDuration: duration > 0 ? duration : undefined,
        enabled: !!((malId || mediaId) && episodeNumber),
        mediaId: mediaId ?? null,
        chapters,
    })

    const storeKey = malId || mediaId
    const skipTimesOp = useMemo<SkipWindow | undefined>(
        () => resolveOpWindow(skipTimes, chapters, storeKey ? seriesSkipTimes[String(storeKey)] : undefined),
        [skipTimes, chapters, storeKey, seriesSkipTimes],
    )
    const skipTimesEd = useMemo<SkipWindow | undefined>(
        () => resolveEdWindow(skipTimes, chapters, storeKey ? seriesSkipTimes[String(storeKey)] : undefined, duration, mediaFormat),
        [skipTimes, chapters, storeKey, duration, seriesSkipTimes, mediaFormat],
    )

    useEffect(() => {
        if (!storeKey || duration <= 0) return

        const cached = seriesSkipTimes[String(storeKey)]
        let opStart = cached?.opStart
        let opEnd = cached?.opEnd
        let edOffset = cached?.edOffset
        let edEnd = cached?.edEnd
        let edDuration = cached?.edDuration

        // Se usan las ventanas ya resueltas, no se vuelve a buscar por regex en los capítulos,
        // y nunca se persisten fuentes heurísticas/propagadas ni ventanas inválidas o tardías.
        if (
            skipTimesOp &&
            shouldAutoSkip(skipTimesOp.source) &&
            skipTimesOp.source !== "propagated" &&
            isValidOpeningWindow(skipTimesOp, duration) &&
            isValidOpeningWindow({ startTime: skipTimesOp.startTime, endTime: skipTimesOp.endTime, source: "propagated" }, duration)
        ) {
            opStart = skipTimesOp.startTime
            opEnd = skipTimesOp.endTime
        }
        if (skipTimesEd && shouldAutoSkipOutro(skipTimesEd.source) && skipTimesEd.source !== "propagated" && isValidEndingWindow(skipTimesEd, duration, mediaFormat)) {
            edOffset = skipTimesEd.startTime
            edEnd = skipTimesEd.endTime
            edDuration = duration
        }

        const hasOp = typeof opStart === "number" && typeof opEnd === "number"
        const hasEd = typeof edOffset === "number" && edOffset > 0
        if (hasOp || hasEd) {
            if (
                cached?.opStart !== opStart ||
                cached?.opEnd !== opEnd ||
                cached?.edOffset !== edOffset ||
                cached?.edEnd !== edEnd ||
                cached?.edDuration !== edDuration
            ) {
                saveSeriesSkipTimes(storeKey, opStart, opEnd, edOffset, edEnd, edDuration)
            }
        }
    }, [storeKey, duration, mediaFormat, skipTimesOp, skipTimesEd, seriesSkipTimes, saveSeriesSkipTimes])

    // Espera a que carguen los metadatos/capítulos y a tener un OP válido antes de consultar Drive:
    // así nunca dispara from=0 prematuramente ni usa un OP degenerado, y resta 2s al fin del OP
    // para no recortar una placa inmediata saltando todos los cues de karaoke del opening.
    const validOp =
        skipTimesOp && isValidOpeningWindow(skipTimesOp, duration > 0 ? duration : Infinity)
            ? skipTimesOp
            : undefined
    const hasMetadataLoaded = duration > 0 || chapters.length > 0
    const hasRecapChapter = chapters.some(
        c => isRecapChapter(c) && Number.isFinite(c.startTime) && Number.isFinite(c.endTime) && c.endTime - c.startTime >= 1,
    )
    const titleCardFrom = validOp ? Math.max(0, Math.floor(validOp.endTime) - 2) : 0
    const titleCard = useDriveTitleCard({
        path: drivePath,
        from: titleCardFrom,
        enabled: !hasRecapChapter && hasMetadataLoaded && (!skipTimesLoading || Boolean(validOp)),
    })
    const skipTimesRecap = useMemo(
        () => resolveRecapWindow(skipTimes, chapters, titleCard, skipTimesOp),
        [skipTimes, chapters, titleCard, skipTimesOp],
    )
    const skipTimesPreview = useMemo(
        () => resolvePreviewWindow(skipTimes, chapters, duration, skipTimesEd),
        [skipTimes, chapters, duration, skipTimesEd],
    )
    return { skipTimesOp, skipTimesEd, skipTimesRecap, skipTimesPreview }
}
