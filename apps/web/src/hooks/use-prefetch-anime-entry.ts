import { useCallback } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { preloadAnimeEntry } from "@/lib/entry-preloader"

/**
 * Prefetch de la ficha AnimeEntry al hover/focus de una tarjeta.
 * Extraído de SeriesCard/MovieCard, que duplicaban esta lógica.
 */
export function usePrefetchAnimeEntry(id: number | null | undefined) {
    const queryClient = useQueryClient()
    return useCallback(() => {
        if (id == null) return
        preloadAnimeEntry(queryClient, id)
    }, [queryClient, id])
}
