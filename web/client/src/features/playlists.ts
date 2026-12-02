import { ref } from 'vue';
import { api, ApiError, errorMessage, type ApiClient } from '../api/client';
import type { Playlist, PlaylistEntry } from '../../../contracts/index';
export type { Playlist, PlaylistEntry } from '../../../contracts/index';
export type PlaylistSummary = Playlist;

export const MAX_PLAYLISTS = 20;
export const MAX_ENTRIES = 100;
const isPlaylist = (value: unknown): value is Playlist => !!value && typeof value === 'object' && Array.isArray((value as Playlist).entries);
const path = (id: string, rest = '') => `/playlists/${encodeURIComponent(id)}${rest}`;

export function usePlaylists(client: ApiClient = api) {
  const lists = ref<PlaylistSummary[]>([]);
  const selected = ref<Playlist | null>(null);
  const busy = ref(false);
  const error = ref('');
  const conflict = ref(false);
  /** Progress of a multi-step reorder, e.g. { done: 3, total: 12 }. */
  const progress = ref<{ done: number; total: number } | null>(null);
  let epoch = 0;
  async function refresh() {
    try {
      const response = await client.request<{ items: PlaylistSummary[] }>('/playlists');
      lists.value = response.items;
      // Keep the open detail in step with any revision the summary already reflects.
      const fresh = selected.value && response.items.find(list => list.id === selected.value!.id);
      if (fresh && fresh.revision > selected.value!.revision) selected.value = fresh;
    } catch (failure) { error.value = errorMessage(failure); }
  }
  async function open(id: string) {
    const own = ++epoch;
    busy.value = true; error.value = ''; conflict.value = false;
    try {
      const value = await client.request<Playlist>(path(id));
      if (own === epoch) selected.value = value;
    } catch (failure) { if (own === epoch) { selected.value = null; error.value = errorMessage(failure); } }
    finally { if (own === epoch) busy.value = false; }
  }
  async function reloadDetail(id: string, own: number) {
    try {
      const detail = await client.request<Playlist>(path(id));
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
    if (busy.value) return undefined;
    busy.value = true; error.value = ''; conflict.value = false;
    const own = epoch;
    try {
      const result = await client.request<T>(target, { method, body });
      if (updating && !skipDetail && selected.value?.id === updating) {
        // Mutations answer with the updated playlist; only fall back to a GET when they do not.
        if (isPlaylist(result) && result.id === updating) { if (own === epoch) selected.value = result; }
        else await reloadDetail(updating, own);
      }
      await refresh();
      return result;
    } catch (failure) {
      if (handleFailure(failure)) {
        if (updating) await reloadDetail(updating, own);
        await refresh();
      }
      return undefined;
    } finally { busy.value = false; }
  }
  async function create(name: string, songIds: string[] = []) {
    const created = await write<Playlist>('/playlists', 'POST', { name, ...(songIds.length ? { songIds: songIds.slice(0, MAX_ENTRIES) } : {}) });
    if (created) selected.value = created;
    return created ?? null;
  }
  const rename = (list: Playlist, name: string) => write(path(list.id), 'PATCH', { revision: list.revision, name }, list.id);
  async function remove(list: Playlist) {
    await write(path(list.id), 'DELETE', { revision: list.revision }, list.id, true);
    // DELETE may return no body: use the error state to determine success.
    if (!error.value) { if (selected.value?.id === list.id) selected.value = null; return true; }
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
    if (busy.value) return false;
    busy.value = true; error.value = ''; conflict.value = false;
    const own = epoch;
    let current = list;
    try {
      const steps = orderedEntryIds.filter((id, index) => current.entries[index]?.entryId !== id).length;
      progress.value = { done: 0, total: steps };
      for (let index = 0; index < orderedEntryIds.length; index++) {
        if (current.entries[index]?.entryId === orderedEntryIds[index]) continue;
        const result = await client.request<Playlist>(path(list.id, `/entries/${encodeURIComponent(orderedEntryIds[index]!)}`),
          { method: 'PATCH', body: { revision: current.revision, position: index + 1 } });
        if (!isPlaylist(result)) throw new Error('曲庫未回傳更新後的清單。');
        current = result;
        if (own === epoch && selected.value?.id === list.id) selected.value = current;
        progress.value = { done: progress.value.done + 1, total: Math.max(steps, progress.value.done + 1) };
      }
      return true;
    } catch (failure) {
      if (handleFailure(failure)) await reloadDetail(list.id, own);
      return false;
    } finally {
      progress.value = null; busy.value = false;
      await refresh();
    }
  }
  function dispose() { ++epoch; selected.value = null; lists.value = []; }
  return { lists, selected, busy, error, conflict, progress, refresh, open, create, rename, remove, add, removeEntry, move, restore, reorder, dispose };
}
