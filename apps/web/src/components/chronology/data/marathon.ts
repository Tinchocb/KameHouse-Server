import type { VolumeData } from '../types';
import { isSameQueueItem, type PlaylistItem } from '@/lib/stores/queue-store';
import { playTargetFor } from './cardModel';
import { getTmdbIdForVolume } from './episodeMapping';
import { getSagaFallbackImages } from './sagaImages';
import type { SpanProgress } from './spanProgress';

/** Mi Lista guarda como máximo 50 elementos entre sesiones: el maratón no pasa de ahí. */
export const MARATHON_MAX_ITEMS = 50;

type MarathonScope = 'span' | 'era' | 'all';

/**
 * Lapsos del maratón: desde el elegido hasta el final de su era (o de toda la línea si `scope` es
 * "all"). Recibe los lapsos en el orden en que se ven en pantalla.
 */
export function spansForMarathon(
  ordered: readonly VolumeData[],
  fromId: string,
  scope: MarathonScope = 'era',
): VolumeData[] {
  const start = ordered.findIndex((v) => v.id === fromId);
  if (start < 0) return [];
  const out: VolumeData[] = [];
  for (let i = start; i < ordered.length; i++) {
    if (scope === 'era' && ordered[i].seriesId !== ordered[start].seriesId) break;
    out.push(ordered[i]);
    if (scope === 'span') break;
  }
  return out;
}

export interface MarathonEpisodeRef {
  mediaId: number;
  /** TMDB ID de la serie, usado para cruzar stills en caché de cronología. */
  tmdbId?: number;
  /** Episodio absoluto dentro de la serie. */
  episode: number;
  spanId: string;
  seriesTag: string;
  sagaLabel: string;
  /** Respaldo visual 16:9 del lapso/serie si el episodio no tiene miniatura propia. */
  thumbnail?: string;
}

/**
 * Episodios del maratón en orden. El primer lapso arranca en `firstEpisode` (donde seguirías viendo
 * ese lapso); los demás, en su primer episodio. Los lapsos sin serie en la biblioteca se saltan.
 */
export function marathonEpisodeRefs(spans: readonly VolumeData[], firstEpisode?: number): MarathonEpisodeRef[] {
  const refs: MarathonEpisodeRef[] = [];
  spans.forEach((span, index) => {
    if (!span.mediaId || span.episodesCount === 0 || span.startEpisode == null || span.endEpisode == null) return;
    const from = index === 0 && firstEpisode != null ? Math.max(span.startEpisode, firstEpisode) : span.startEpisode;
    const tmdbId = getTmdbIdForVolume(span);
    const spanFallback = getSagaFallbackImages(span.id)[0] || span.backdropUrl || span.posterUrl;
    for (let ep = from; ep <= span.endEpisode; ep++) {
      refs.push({
        mediaId: span.mediaId,
        tmdbId,
        episode: ep,
        spanId: span.id,
        seriesTag: span.seriesTag,
        sagaLabel: span.sagaLabel,
        thumbnail: spanFallback,
      });
    }
  });
  return refs;
}

/** Episodio con el que arranca el maratón: el mismo que el botón principal de la tarjeta. */
export function marathonStartEpisode(
  volume: Pick<VolumeData, 'startEpisode' | 'recommendedStartEpisode'>,
  progress: Pick<SpanProgress, 'percent' | 'nextEpisode' | 'watched'> | undefined,
): number {
  return playTargetFor(volume, progress?.watched ?? false, progress?.percent ?? 0, progress?.nextEpisode).episode;
}

export interface MarathonEpisodeFile {
  path: string;
  /** Miniatura propia del episodio (still de biblioteca/TMDB o fotograma del video). */
  thumbnail?: string;
  /** Respaldo alternativo si la miniatura principal falla. */
  fallbackThumbnail?: string;
  /** MAL ID de la serie, usado para AniSkip y pre-carga del siguiente episodio. */
  malId?: number | null;
}

/** Archivos locales por serie: mediaId → (episodio → ruta o ficha con miniatura). */
export type LocalFileIndex = ReadonlyMap<number, ReadonlyMap<number, string | MarathonEpisodeFile>>;

export interface MarathonPlan {
  items: PlaylistItem[];
  /** Episodios que no tienen archivo local y quedaron fuera. */
  missing: number;
  /** Episodios que sobraron por el tope de Mi Lista. */
  truncated: number;
}

/** Arma los elementos de Mi Lista con los archivos que existen, respetando el tope. */
export function buildMarathonPlan(
  refs: readonly MarathonEpisodeRef[],
  files: LocalFileIndex,
  max: number = MARATHON_MAX_ITEMS,
): MarathonPlan {
  const available: PlaylistItem[] = [];
  let missing = 0;
  for (const ref of refs) {
    const raw = files.get(ref.mediaId)?.get(ref.episode);
    const file = typeof raw === 'string' ? { path: raw } : raw;
    if (!file?.path) {
      missing += 1;
      continue;
    }
    const thumbnail = file.thumbnail || ref.thumbnail;
    const fallbackCandidate = file.fallbackThumbnail || ref.thumbnail;
    const fallbackThumbnail = fallbackCandidate && fallbackCandidate !== thumbnail ? fallbackCandidate : undefined;
    const malId = file.malId;
    available.push({
      id: file.path,
      title: ref.seriesTag,
      subtitle: `Episodio ${ref.episode} · ${ref.sagaLabel}`,
      playableUrl: file.path,
      thumbnail,
      ...(fallbackThumbnail ? { fallbackThumbnail } : {}),
      mediaId: ref.mediaId,
      episodeNumber: ref.episode,
      ...(malId != null ? { malId } : {}),
      mediaFormat: 'TV',
    });
  }
  return { items: available.slice(0, max), missing, truncated: Math.max(0, available.length - max) };
}

export type MarathonMode = 'append' | 'replace';

/** Mi Lista resultante: al final de lo que ya hay (sin repetir) o reemplazándola. */
export function mergeMarathon(
  existing: readonly PlaylistItem[],
  items: readonly PlaylistItem[],
  mode: MarathonMode,
  max: number = MARATHON_MAX_ITEMS,
): PlaylistItem[] {
  if (mode === 'replace') return items.slice(0, max);
  const hydratedExisting = existing.map((item) => {
    const incoming = items.find((candidate) => isSameQueueItem(item, candidate));
    if (!incoming) return item;
    const nextThumbnail = item.thumbnail || incoming.thumbnail;
    const nextFallback = item.fallbackThumbnail || incoming.fallbackThumbnail;
    const nextMalId = item.malId ?? incoming.malId;
    if (
      nextThumbnail === item.thumbnail &&
      nextFallback === item.fallbackThumbnail &&
      nextMalId === item.malId
    ) {
      return item;
    }
    return {
      ...item,
      thumbnail: nextThumbnail,
      fallbackThumbnail: nextFallback,
      ...(nextMalId !== undefined ? { malId: nextMalId } : {}),
    };
  });
  const fresh = items.filter((candidate) => !hydratedExisting.some((item) => isSameQueueItem(item, candidate)));
  return [...hydratedExisting, ...fresh].slice(0, max);
}

/** Cuántos episodios entraron de verdad a Mi Lista (con "añadir al final" puede haber menos lugar que episodios). */
export function marathonAdded(existingCount: number, mergedCount: number, mode: MarathonMode): number {
  return mode === 'replace' ? mergedCount : Math.max(0, mergedCount - existingCount);
}

/** Texto del aviso al armar el maratón: cuántos episodios entraron y qué quedó afuera. */
export function marathonSummary(added: number, plan: Pick<MarathonPlan, 'items' | 'missing' | 'truncated'>): string {
  const base = `${added} ${added === 1 ? 'episodio' : 'episodios'}`;
  const left = plan.truncated + Math.max(0, plan.items.length - added);
  const notes: string[] = [];
  if (left > 0) notes.push(`Mi Lista admite hasta ${MARATHON_MAX_ITEMS}: ${left === 1 ? 'quedó fuera 1' : `quedaron fuera ${left}`}`);
  if (plan.missing > 0) notes.push(`${plan.missing} sin archivo en tu biblioteca`);
  return notes.length > 0 ? `${base}. ${notes.join('; ')}.` : base;
}
