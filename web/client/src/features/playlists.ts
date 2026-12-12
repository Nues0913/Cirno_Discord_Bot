import { ref, shallowRef } from 'vue';
import { playlistMoves } from './sorting';
import { api, ApiError, errorMessage, type ApiClient } from '../api/client';
import type { Playlist, PlaylistEntry } from '../../../contracts/index';
export type { Playlist, PlaylistEntry } from '../../../contracts/index';
export type PlaylistSummary = Playlist;

export const MAX_PLAYLISTS = 20;
export const MAX_ENTRIES = 100;
const isPlaylist = (value: unknown): value is Playlist => !!value && typeof value === 'object' && Array.isArray((value as Playlist).entries);
const path = (id: string, rest = '') => `/playlists/${encodeURIComponent(id)}${rest}`;

export function usePlaylists(client: ApiClient = api) {
  const lists = shallowRef<PlaylistSummary[]>([]);
  const selected = shallowRef<Playlist | null>(null);
  const busy = ref(false);
  const error = ref('');
  const conflict = ref(false);
  /** Progress of a multi-step reorder, e.g. { done: 3, total: 12 }. */
  const progress = ref<{ done: number; total: number } | null>(null);
  let epoch = 0;
  let version = 0;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  async function refresh() {
    if (signal.aborted) return;
    const own = ++version;
    try {
      const response = await client.request<{ items: PlaylistSummary[] }>('/playlists', { signal });
      if (own !== version || signal.aborted) return;
      lists.value = response.items;
      // Keep the open detail in step with any revision the summary already reflects.
      const fresh = selected.value && response.items.find(list => list.id === selected.value!.id);
      if (fresh && fresh.revision > selected.value!.revision) selected.value = fresh;
    } catch (failure) { if (own === version && !signal.aborted) error.value = errorMessage(failure); }
  }
  function replaceList(value: Playlist) {
    if (!lists.value.some(list => list.id === value.id)) return false;
    ++version;
    lists.value = lists.value.map(list => list.id === value.id && list.revision <= value.revision ? value : list);
    return true;
  }
  async function open(id: string) {
    if (signal.aborted) return;
    const own = ++epoch;
    busy.value = true; error.value = ''; conflict.value = false;
    try {
      const value = await client.request<Playlist>(path(id), { signal });
      if (own === epoch) {
        selected.value = value;
        replaceList(value);
      }
    } catch (failure) { if (own === epoch) { selected.value = null; error.value = errorMessage(failure); } }
    finally { if (own === epoch) busy.value = false; }
  }
  async function reloadDetail(id: string, own: number) {
    try {
      const detail = await client.request<Playlist>(path(id), { signal });
      if (own === epoch && selected.value?.id === id) selected.value = detail;
    } catch { if (own === epoch && selected.value?.id === id) selected.value = null; }
  }
  function handleFailure(failure: unknown) {
    if (failure instanceof ApiError && failure.status === 409) {
      conflict.value = true;
      error.value = '清單已被其他操作更新。已載入最新內容，請檢查後重新操作；刪除需要重新確認。';
      return true;
    }
    error.value = errorMessage(failure);
    return false;
  }
  async function write<T>(target: string, method: string, body: unknown, updating?: string, skipDetail = false) {
    if (busy.value || signal.aborted) return undefined;
    busy.value = true; error.value = ''; conflict.value = false;
    const own = epoch;
    try {
      const result = await client.request<T>(target, { method, body, signal });
      if (signal.aborted) return undefined;
      if (updating && !skipDetail && selected.value?.id === updating) {
        // Mutations answer with the updated playlist; only fall back to a GET when they do not.
        if (isPlaylist(result) && result.id === updating) { if (own === epoch) selected.value = result; }
        else await reloadDetail(updating, own);
      }
      if (!isPlaylist(result) || !replaceList(result)) await refresh();
      return signal.aborted ? undefined : result;
    } catch (failure) {
      if (!signal.aborted && handleFailure(failure)) {
        if (updating) await reloadDetail(updating, own);
        await refresh();
      }
      return undefined;
    } finally { if (own === epoch) busy.value = false; }
  }
  async function create(name: string, songIds: string[] = []) {
    const created = await write<Playlist>('/playlists', 'POST', { name, ...(songIds.length ? { songIds: songIds.slice(0, MAX_ENTRIES) } : {}) });
    if (created) selected.value = created;
    return created ?? null;
  }
  const rename = (list: Playlist, name: string) => write(path(list.id), 'PATCH', { revision: list.revision, name }, list.id);
  async function remove(list: Playlist) {
    if (busy.value || signal.aborted) return false;
    await write(path(list.id), 'DELETE', { revision: list.revision }, list.id, true);
    // DELETE may return no body: use the error state to determine success.
    if (!signal.aborted && !error.value) { if (selected.value?.id === list.id) selected.value = null; return true; }
    return false;
  }
  /** Adds one or many songs in a single revision. Returns the updated playlist on success. */
  function add(list: PlaylistSummary, songIds: string | string[]) {
    const ids = (Array.isArray(songIds) ? songIds : [songIds]).slice(0, MAX_ENTRIES - list.entries.length);
    if (!ids.length) { error.value = `「${list.name}」已達 ${MAX_ENTRIES} 首上限。`; return Promise.resolve(undefined); }
    return write<Playlist>(path(list.id, '/entries'), 'POST', { revision: list.revision, songIds: ids }, list.id);
  }
  const removeEntry = (list: Playlist, entry: PlaylistEntry) => write<Playlist>(path(list.id, `/entries/${encodeURIComponent(entry.entryId)}`), 'DELETE', { revision: list.revision }, list.id);
  const move = (list: Playlist, entry: PlaylistEntry, position: number) => write<Playlist>(path(list.id, `/entries/${encodeURIComponent(entry.entryId)}`), 'PATCH', { revision: list.revision, position }, list.id);

  /** Undo for a removed entry: add the song again, then put it back where it was. */
  async function restore(listId: string, songId: string, position: number) {
    const list = lists.value.find(value => value.id === listId) ?? (selected.value?.id === listId ? selected.value : undefined);
    if (!list) return false;
    const added = await add(list, songId);
    if (!added) return false;
    const entry = added.entries.at(-1);
    if (entry && position < added.entries.length) await move(added, entry, position);
    return !error.value;
  }

  /**
   * Stores a new entry order with the fewest single-entry moves. Each move carries the
   * revision returned by the previous one, so a concurrent edit stops the sequence.
   */
  async function reorder(list: Playlist, orderedEntryIds: string[]) {
    if (busy.value || signal.aborted) return false;
    busy.value = true; error.value = ''; conflict.value = false;
    const own = epoch;
    let current = list;
    try {
      const moves = playlistMoves(list.entries.map(entry => entry.entryId), orderedEntryIds);
      for (const [index, move] of moves.entries()) {
        progress.value = { done: index, total: moves.length };
        const result = await client.request<Playlist>(path(list.id, `/entries/${encodeURIComponent(move.entryId)}`),
          { method: 'PATCH', body: { revision: current.revision, position: move.position }, signal });
        if (signal.aborted) return false;
        if (!isPlaylist(result) || result.id !== list.id) throw new Error('曲庫未回傳更新後的清單。');
        current = result;
        if (own === epoch && selected.value?.id === list.id) selected.value = current;
      }
      if (!replaceList(current)) await refresh();
      return true;
    } catch (failure) {
      if (!signal.aborted) {
        if (handleFailure(failure)) await reloadDetail(list.id, own);
        await refresh();
      }
      return false;
    } finally {
      progress.value = null;
      if (own === epoch) busy.value = false;
    }
  }
  function dispose() {
    lifetime.abort(); ++epoch; ++version;
    selected.value = null; lists.value = []; busy.value = false; progress.value = null;
  }
  return { lists, selected, busy, error, conflict, progress, refresh, open, create, rename, remove, add, removeEntry, move, restore, reorder, dispose };
}
