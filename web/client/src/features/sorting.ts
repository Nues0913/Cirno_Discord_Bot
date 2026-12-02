import type { Song } from './catalog';
import type { PlaylistEntry } from './playlists';

/** Sorting is a view concern: it never changes catalog paging or stored playlist order. */
export type SortKey = 'default' | 'title-asc' | 'title-desc' | 'artist-asc' | 'duration-asc' | 'duration-desc' | 'recent' | 'reverse';
export type SortOption = { key: SortKey; label: string };

export const catalogSorts: SortOption[] = [
  { key: 'default', label: '曲庫順序' },
  { key: 'title-asc', label: '歌名 A → Z' },
  { key: 'title-desc', label: '歌名 Z → A' },
  { key: 'artist-asc', label: '演出者' },
  { key: 'duration-asc', label: '時長：短 → 長' },
  { key: 'duration-desc', label: '時長：長 → 短' },
  { key: 'recent', label: '最近更新' },
];

export const playlistSorts: SortOption[] = [
  { key: 'default', label: '自訂順序' },
  { key: 'reverse', label: '最新加入' },
  { key: 'title-asc', label: '歌名 A → Z' },
  { key: 'title-desc', label: '歌名 Z → A' },
  { key: 'artist-asc', label: '演出者' },
  { key: 'duration-asc', label: '時長：短 → 長' },
  { key: 'duration-desc', label: '時長：長 → 短' },
];

// Root (en) collation: numbers, then Latin, then CJK — the order music apps usually show.
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
type Sortable = { title: string; artist?: string | null; durationSeconds?: number | null; updatedAt?: string };

/** Empty values always sink to the end, whichever direction is chosen. */
function compareOptional<T>(a: T | null | undefined, b: T | null | undefined, compare: (x: T, y: T) => number) {
  const missingA = a == null || a === ''; const missingB = b == null || b === '';
  if (missingA || missingB) return missingA === missingB ? 0 : missingA ? 1 : -1;
  return compare(a, b);
}

export function compareBy(key: SortKey): ((a: Sortable, b: Sortable) => number) | null {
  switch (key) {
    case 'title-asc': return (a, b) => collator.compare(a.title, b.title);
    case 'title-desc': return (a, b) => collator.compare(b.title, a.title);
    case 'artist-asc': return (a, b) => compareOptional(a.artist?.trim(), b.artist?.trim(), collator.compare) || collator.compare(a.title, b.title);
    case 'duration-asc': return (a, b) => compareOptional(a.durationSeconds, b.durationSeconds, (x, y) => x - y);
    case 'duration-desc': return (a, b) => compareOptional(a.durationSeconds, b.durationSeconds, (x, y) => y - x);
    case 'recent': return (a, b) => compareOptional(Date.parse(a.updatedAt ?? ''), Date.parse(b.updatedAt ?? ''), (x, y) => y - x);
    default: return null;
  }
}

/** Stable sort; `default` keeps the source order and `reverse` flips it. */
export function sortItems<T>(items: readonly T[], key: SortKey, view: (item: T) => Sortable): T[] {
  if (key === 'reverse') return [...items].reverse();
  const compare = compareBy(key);
  if (!compare) return [...items];
  return items.map((item, index) => ({ item, index }))
    .sort((a, b) => compare(view(a.item), view(b.item)) || a.index - b.index)
    .map(value => value.item);
}

export const sortSongs = (songs: readonly Song[], key: SortKey) => sortItems(songs, key, song => song);

/** Playlist entries carry no duration; the loaded catalog fills it in where known. */
export function sortEntries(entries: readonly PlaylistEntry[], key: SortKey, durations: ReadonlyMap<string, number | null | undefined> = new Map()) {
  return sortItems(entries, key, entry => ({ title: entry.title, artist: entry.artist, durationSeconds: durations.get(entry.id) }));
}

export function matchesFilter(value: { title: string; artist?: string | null }, filter: string) {
  const needle = filter.trim().toLocaleLowerCase();
  return !needle || value.title.toLocaleLowerCase().includes(needle) || !!value.artist?.toLocaleLowerCase().includes(needle);
}

/** Per-viewer preference only; failures (private mode, blocked storage) fall back to defaults. */
export function rememberedSort(name: string, allowed: SortOption[]): SortKey {
  try {
    const value = globalThis.localStorage?.getItem(`cirno.sort.${name}`);
    return allowed.some(option => option.key === value) ? value as SortKey : 'default';
  } catch { return 'default'; }
}
export function rememberSort(name: string, key: SortKey) {
  try { globalThis.localStorage?.setItem(`cirno.sort.${name}`, key); } catch { /* Preference is optional. */ }
}
