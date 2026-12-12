<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import Icon from '../components/Icon.vue';
import CoverArt from '../components/CoverArt.vue';
import AddToPlaylistMenu from '../components/AddToPlaylistMenu.vue';
import type { Song } from '../features/catalog';
import type { PlaylistSummary } from '../features/playlists';
import { formatTime, formatTotal, fallbackArtist } from '../features/format';
import { catalogSorts, rememberSort, rememberedSort, sortSongs, type SortKey } from '../features/sorting';

const props = defineProps<{ songs: Song[]; lists: PlaylistSummary[]; query: string; busy: boolean; error: string; hasMore: boolean; searchMode: boolean; target: 'discord' | 'browser'; canPlay: boolean; currentId?: string; playing?: boolean }>();
const emit = defineEmits<{ search: [query: string]; more: []; loadAll: []; play: [song: Song]; playMany: [songs: Song[], shuffle: boolean]; enqueue: [songs: Song[], position: 'last' | 'next']; add: [songIds: string[], listId: string]; createWith: [songIds: string[]] }>();

const sort = ref<SortKey>(rememberedSort('catalog', catalogSorts));
watch(sort, value => rememberSort('catalog', value));
const visible = computed(() => sortSongs(props.songs, sort.value));
const totalSeconds = computed(() => props.songs.reduce((sum, song) => sum + (song.durationSeconds ?? 0), 0));

const selection = ref(new Set<string>());
const selectedSongs = computed(() => visible.value.filter(song => selection.value.has(song.id)));
const allSelected = computed(() => visible.value.length > 0 && selectedSongs.value.length === visible.value.length);
const selectionMode = computed(() => selection.value.size > 0);
watch(() => props.query, clearSelection);
watch(sort, () => { anchor = null; });
// Drop ids that are no longer listed (new search, reset) so batch actions never act on hidden rows.
watch(() => props.songs, songs => {
  const present = new Set(songs.map(song => song.id));
  if ([...selection.value].some(id => !present.has(id))) selection.value = new Set([...selection.value].filter(id => present.has(id)));
});
let anchor: number | null = null;
function toggle(song: Song, index: number, event?: MouseEvent) {
  const next = new Set(selection.value);
  const on = !next.has(song.id);
  // Shift-click selects the range from the last toggled row.
  if (event?.shiftKey && anchor !== null) {
    const [from, to] = anchor < index ? [anchor, index] : [index, anchor];
    for (const item of visible.value.slice(from, to + 1)) on ? next.add(item.id) : next.delete(item.id);
  } else on ? next.add(song.id) : next.delete(song.id);
  anchor = index; selection.value = next;
}
function toggleAll() { anchor = null; selection.value = allSelected.value ? new Set() : new Set(visible.value.map(song => song.id)); }
function clearSelection() { selection.value = new Set(); anchor = null; }

function headerSort(column: 'title' | 'artist' | 'duration') {
  const cycle: Record<typeof column, SortKey[]> = { title: ['title-asc', 'title-desc'], artist: ['artist-asc'], duration: ['duration-asc', 'duration-desc'] };
  const keys = cycle[column]; const at = keys.indexOf(sort.value);
  // Third click on a column returns to the library order.
  sort.value = at === -1 ? keys[0]! : keys[at + 1] ?? 'default';
}
const ariaSort = (column: 'title' | 'artist' | 'duration') => {
  if (sort.value === `${column}-asc`) return 'ascending';
  if (sort.value === `${column}-desc`) return 'descending';
  return 'none';
};
const selectedIds = computed(() => selectedSongs.value.map(song => song.id));
function batch(action: 'play' | 'shuffle' | 'next' | 'last') {
  const songs = selectedSongs.value;
  if (action === 'play' || action === 'shuffle') emit('playMany', songs, action === 'shuffle');
  else emit('enqueue', songs, action);
  clearSelection();
}
</script>
<template>
  <section class="catalog-page">
    <header class="page-hero">
      <div>
        <p class="eyebrow">{{ searchMode || query ? 'FIND YOUR SOUND' : 'EXPLORE YOUR LIBRARY' }}</p>
        <h2>{{ searchMode || query ? '搜尋歌曲' : '全部歌曲' }}<span class="count">{{ songs.length }}</span></h2>
        <p class="muted small">已載入 {{ songs.length }} 首{{ totalSeconds ? ` · 約 ${formatTotal(totalSeconds)}` : '' }}{{ query ? ` · 「${query}」的搜尋結果` : ' · 來自你的音樂曲庫' }}</p>
      </div>
      <div class="hero-actions">
        <button class="primary" :disabled="!canPlay || !songs.length" @click="emit('playMany', visible.slice(0, 100), false)"><Icon name="play" :size="15" />播放全部</button>
        <button class="secondary" :disabled="!canPlay || !songs.length" @click="emit('playMany', visible, true)"><Icon name="shuffle" :size="15" />隨機播放</button>
      </div>
    </header>

    <div class="list-toolbar">
      <label class="search-field"><Icon name="search" :size="19" /><span class="sr-only">搜尋歌曲名稱或演出者</span><input :value="query" type="search" maxlength="200" aria-label="搜尋歌曲名稱或演出者" placeholder="搜尋歌曲名稱或演出者…" @input="emit('search', ($event.target as HTMLInputElement).value)" /><button v-if="query" class="icon-button clear-search" type="button" aria-label="清除搜尋" @click="emit('search', '')"><Icon name="close" :size="15" /></button><kbd v-else>/</kbd></label>
      <label class="sort-select"><Icon name="sort" :size="17" /><span class="sr-only">排序方式</span><select v-model="sort" aria-label="排序方式"><option v-for="option in catalogSorts" :key="option.key" :value="option.key">{{ option.label }}</option></select><Icon name="down" :size="13" /></label>
    </div>
    <p v-if="sort !== 'default' && hasMore" class="sort-hint"><Icon name="sort" :size="14" />排序只套用在已載入的 {{ songs.length }} 首。<button class="text-button" :disabled="busy" @click="emit('loadAll')">載入全部後排序</button></p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <div v-if="selectionMode" class="batch-bar" role="toolbar" aria-label="已選歌曲操作">
      <span class="batch-count"><strong>{{ selectedSongs.length }}</strong> 首已選取</span>
      <div class="batch-actions">
        <button class="primary" :disabled="!canPlay" @click="batch('play')"><Icon name="play" :size="14" />播放</button>
        <button class="secondary" :disabled="!canPlay" @click="batch('next')"><Icon name="next" :size="14" />下一首播放</button>
        <button class="secondary" :disabled="!canPlay" @click="batch('last')"><Icon name="plus" :size="14" />加入佇列</button>
        <AddToPlaylistMenu :lists="lists" :song-ids="selectedIds" label="已選歌曲加入清單" @add="listId => { emit('add', selectedIds, listId); clearSelection(); }" @create="emit('createWith', selectedIds); clearSelection();" />
      </div>
      <button class="icon-button" aria-label="取消選取" title="取消選取" @click="clearSelection"><Icon name="close" :size="16" /></button>
    </div>

    <div class="song-table" :class="{ selecting: selectionMode }" role="table" aria-label="歌曲曲庫">
      <div class="song-row table-head" role="row">
        <span class="select-cell" role="columnheader"><input type="checkbox" :checked="allSelected" :indeterminate="selectionMode && !allSelected" :disabled="!visible.length" aria-label="全選已載入的歌曲" @change="toggleAll" /></span>
        <span role="columnheader">#</span>
        <span role="columnheader" :aria-sort="ariaSort('title')"><button class="sort-head" :class="{ on: sort.startsWith('title') }" @click="headerSort('title')">歌曲<Icon v-if="sort.startsWith('title')" :name="sort === 'title-desc' ? 'down' : 'up'" :size="12" /></button></span>
        <span class="artist-column" role="columnheader" :aria-sort="ariaSort('artist')"><button class="sort-head" :class="{ on: sort === 'artist-asc' }" @click="headerSort('artist')">演出者<Icon v-if="sort === 'artist-asc'" name="up" :size="12" /></button></span>
        <span role="columnheader" :aria-sort="ariaSort('duration')"><button class="sort-head" :class="{ on: sort.startsWith('duration') }" aria-label="時長" @click="headerSort('duration')"><Icon name="clock" :size="14" /><Icon v-if="sort.startsWith('duration')" :name="sort === 'duration-desc' ? 'down' : 'up'" :size="12" /></button></span>
        <span class="sr-only" role="columnheader">操作</span>
      </div>
      <div v-for="(song, index) in visible" :key="song.id" v-memo="[song, index, lists, canPlay, selection.has(song.id), song.id === currentId, song.id === currentId && playing]" class="song-row" :class="{ selected: selection.has(song.id), current: song.id === currentId }" role="row" @dblclick="canPlay && !($event.target as HTMLElement).closest('button, input, .menu-anchor') && emit('play', song)">
        <span class="select-cell" role="cell"><input type="checkbox" :checked="selection.has(song.id)" :aria-label="`選取 ${song.title}`" @click="toggle(song, index, $event)" /></span>
        <div class="row-number" role="cell"><span>{{ song.id === currentId && playing ? '' : String(index + 1).padStart(2, '0') }}</span><span v-if="song.id === currentId && playing" class="equalizer"><i></i><i></i><i></i></span><button class="icon-button row-play" :aria-label="`播放 ${song.title}`" :disabled="!canPlay" @click="emit('play', song)"><Icon name="play" :size="15" /></button></div>
        <div class="song-title-cell" role="cell"><CoverArt :seed="song.id" :song-id="song.id" :title="song.title" size="sm" /><div class="truncate"><span class="song-name" :title="song.title">{{ song.title }}</span><span class="mobile-artist">{{ fallbackArtist(song.artist) }}</span></div></div>
        <span class="artist-column muted truncate" role="cell">{{ fallbackArtist(song.artist) }}</span><span class="duration" role="cell">{{ formatTime(song.durationSeconds) }}</span>
        <div class="row-actions" role="cell"><button class="icon-button" :disabled="!canPlay" :aria-label="`${song.title} 下一首播放`" title="下一首播放" @click="emit('enqueue', [song], 'next')"><Icon name="next" :size="16" /></button><button class="icon-button" :disabled="!canPlay" :aria-label="`${song.title} 加入佇列`" title="加入佇列" @click="emit('enqueue', [song], 'last')"><Icon name="plus" :size="17" /></button><AddToPlaylistMenu compact :lists="lists" :song-ids="[song.id]" :label="`${song.title} 加入清單`" @add="listId => emit('add', [song.id], listId)" @create="emit('createWith', [song.id])" /></div>
      </div>
    </div>
    <div v-if="!songs.length && !busy && !error" class="empty-state"><span class="empty-icon"><Icon :name="query ? 'search' : 'music'" :size="35" /></span><h3>{{ query ? '沒有找到這首歌' : '曲庫還沒有歌曲' }}</h3><p>{{ query ? '試試其他名稱或演出者。' : '前往上傳頁，為音樂室帶來第一首歌。' }}</p><a v-if="!query" class="secondary" href="/web/upload"><Icon name="upload" :size="17" />前往上傳頁</a></div>
    <div v-if="busy" class="inline-loading" role="status"><span class="loading-ring"></span>正在載入歌曲…</div>
    <div v-else-if="hasMore" class="load-more"><button class="secondary" @click="emit('more')">載入更多歌曲<Icon name="down" :size="16" /></button><button class="text-button" @click="emit('loadAll')">全部載入</button></div>
    <p v-else-if="songs.length" class="list-end">{{ query ? '已載入所有搜尋結果' : '已瀏覽至曲庫末尾' }}<span>·</span>{{ songs.length }} 首已載入</p>
    <p class="shortcut-hint"><kbd>/</kbd> 搜尋　<kbd>Space</kbd> 播放／暫停　<kbd>Shift</kbd>＋點選 連續選取　雙擊歌曲直接播放</p>
  </section>
</template>
