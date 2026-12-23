import { useServerQuery, buildApiQuery } from "@/api/client/requests"
import { API_ENDPOINTS } from "@/api/generated/endpoints"
import { Anime_LibraryCollection } from "@/api/generated/types"


export const fetchLibraryCollection = async () => {
    return buildApiQuery<Anime_LibraryCollection>({
        endpoint: API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.endpoint,
        method: API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.methods[0],
    })
}

export function useGetLibraryCollection(
    { enabled = true, muteError = false }: { enabled?: boolean; muteError?: boolean } = {},
) {
    return useServerQuery<Anime_LibraryCollection, void, Anime_LibraryCollection>({
        endpoint: API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.endpoint,
        method: API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.methods[0],
        queryKey: [API_ENDPOINTS.ANIME_COLLECTION.GetLibraryCollection.key],
        enabled,
        muteError,
        refetchOnWindowFocus: false,
        staleTime: 5 * 60 * 1000,
        placeholderData: (previousData) => previousData,
    })
}



