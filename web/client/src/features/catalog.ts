import { ref, shallowRef } from 'vue';
import { api, errorMessage, type ApiClient } from '../api/client';
import type { Song, SongPage } from '../../../contracts/index';
export type { Song, SongPage } from '../../../contracts/index';

/** One owner for query/cursor state; abort and epoch guard cover ignored cancellation. */
export function useCatalog(client: ApiClient = api) {
  const songs = shallowRef<Song[]>([]);
  const ids = new Set<string>();
  const cursors = new Set<string>();
  const query = ref('');
  const cursor = ref<string | null>(null);
  const busy = ref(false);
  const error = ref('');
  let controller: AbortController | undefined;
  let epoch = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  async function load(reset = false) {
    if (!reset && (busy.value || !cursor.value)) return;
    controller?.abort();
    const current = ++epoch;
    controller = new AbortController();
    const signal = controller.signal;
    busy.value = true; error.value = '';
    if (reset) { songs.value = []; cursor.value = null; ids.clear(); cursors.clear(); }
    const params = new URLSearchParams({ limit: '25', query: query.value.trim() });
    if (!reset && cursor.value) params.set('cursor', cursor.value);
    try {
      const result = await client.request<SongPage>(`/songs?${params}`, { signal });
      if (current !== epoch) return;
      const additions = result.items.filter(song => {
        if (ids.has(song.id)) return false;
        ids.add(song.id);
        return true;
      });
      songs.value = songs.value.concat(additions);
      cursor.value = result.nextCursor && !cursors.has(result.nextCursor) ? result.nextCursor : null;
      if (cursor.value) cursors.add(cursor.value);
    } catch (failure) { if (current === epoch && !signal.aborted) error.value = errorMessage(failure); }
    finally { if (current === epoch) busy.value = false; }
  }
  function search(value: string) {
    query.value = value;
    clearTimeout(debounce);
    // Invalidate the old response immediately, before the debounce fires.
    controller?.abort(); ++epoch;
    songs.value = []; cursor.value = null; busy.value = true;
    debounce = setTimeout(() => { void load(true); }, 250);
  }
  /** Pages through the rest of the result (bounded) so a sort can cover every song. */
  async function loadAll(maxPages = 40) {
    for (let page = 0; page < maxPages && cursor.value; page++) {
      const expected = epoch + 1;
      await load();
      // A new search or disposal bumps the epoch past ours: stop paging.
      if (epoch !== expected || error.value) return;
    }
  }
  function dispose() { clearTimeout(debounce); controller?.abort(); ++epoch; busy.value = false; }
  return { songs, query, cursor, busy, error, load, loadAll, search, dispose };
}
