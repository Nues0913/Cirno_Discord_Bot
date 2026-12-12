<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import Icon from '../components/Icon.vue';
import CoverArt from '../components/CoverArt.vue';
import NameDialog from '../components/NameDialog.vue';
import { MAX_ENTRIES, MAX_PLAYLISTS, type Playlist, type PlaylistEntry, type PlaylistSummary } from '../features/playlists';
import { fallbackArtist, formatTime, formatTotal } from '../features/format';
import { matchesFilter, playlistSorts, rememberSort, rememberedSort, sortEntries, type SortKey } from '../features/sorting';

const props = defineProps<{ lists: PlaylistSummary[]; selected: Playlist | null; busy: boolean; error: string; conflict: boolean; target: 'discord' | 'browser'; canPlay: boolean; progress?: { done: number; total: number } | null; durations: ReadonlyMap<string, number | null | undefined>; currentId?: string; playing?: boolean }>();
const emit = defineEmits<{ open: [id: string]; create: [name: string]; rename: [list: Playlist, name: string]; remove: [list: Playlist]; play: [list: Playlist, options: { start?: number; shuffle?: boolean }]; enqueue: [list: Playlist, entry: PlaylistEntry, position: 'last' | 'next']; move: [list: Playlist, entry: PlaylistEntry, index: number]; removeEntry: [list: Playlist, entry: PlaylistEntry, index: number]; reorder: [list: Playlist, entryIds: string[]] }>();

const createRequest = ref(0);
const renameRequest = ref(0);
const deleteDialog = ref<HTMLDialogElement>();
// Rename/delete act on the revision seen when the dialog opened, so a concurrent edit is detected.
const captured = ref<Playlist | null>(null);
function capture() { captured.value = props.selected ? { ...props.selected, entries: [...props.selected.entries] } : null; }
function openRename() { capture(); renameRequest.value++; }
async function openDelete() { capture(); await nextTick(); deleteDialog.value?.showModal(); }
function confirmDelete() { if (captured.value) emit('remove', captured.value); deleteDialog.value?.close(); }

const sort = ref<SortKey>(rememberedSort('playlist', playlistSorts));
watch(sort, value => rememberSort('playlist', value));
const filter = ref('');
watch(() => props.selected?.id, () => { filter.value = ''; });
const rows = computed(() => {
  const entries = props.selected?.entries ?? [];
  const indexed = entries.map((entry, index) => ({ entry, index }));
  const sorted = sortEntries(entries, sort.value, props.durations);
  const position = new Map(indexed.map(value => [value.entry, value.index]));
  return sorted.map(entry => ({ entry, index: position.get(entry)! })).filter(row => matchesFilter(row.entry, filter.value));
});
/** Manual reordering only makes sense while the stored order is what you see. */
const manualOrder = computed(() => sort.value === 'default' && !filter.value.trim());
const knownSeconds = computed(() => (props.selected?.entries ?? []).reduce((sum, entry) => sum + (props.durations.get(entry.id) ?? 0), 0));
const unplayable = computed(() => props.target === 'browser' ? (props.selected?.entries ?? []).filter(entry => !entry.browserPlayable).length : 0);
/** Four distinct songs make a mosaic; a short list uses its first playable song. */
const covers = (list: PlaylistSummary) => [...new Map(list.entries.map(entry => [entry.id, entry])).values()].slice(0, 4);
const firstCover = (list: PlaylistSummary) => list.entries.find(entry => entry.browserPlayable)?.id;
function saveOrder() {
  if (!props.selected) return;
  emit('reorder', props.selected, sortEntries(props.selected.entries, sort.value, props.durations).map(entry => entry.entryId));
  sort.value = 'default';
}

const dragFrom = ref<number | null>(null);
const dragOver = ref<number | null>(null);
function dragStart(event: DragEvent, index: number) {
  dragFrom.value = index;
  if (event.dataTransfer) { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', String(index)); }
}
function dragEnd() { dragFrom.value = null; dragOver.value = null; }
function drop(to: number) {
  if (props.selected && dragFrom.value !== null && dragFrom.value !== to) emit('move', props.selected, props.selected.entries[dragFrom.value]!, to);
  dragEnd();
}
</script>
<template>
  <section class="playlists-page">
    <header class="page-hero">
      <div><p class="eyebrow">COLLECT WHAT YOU LOVE</p><h1>我的播放清單</h1><p class="muted">把喜歡的旋律，整理成你的日常。</p></div>
      <button class="primary" :disabled="busy || lists.length >= MAX_PLAYLISTS" @click="createRequest++"><Icon name="plus" :size="17" />建立清單</button>
    </header>
    <p v-if="error" :class="conflict ? 'notice' : 'error'" role="alert">{{ error }}</p>
    <div class="playlist-cards">
      <button v-for="list in lists" :key="list.id" class="playlist-card" :class="{ selected: selected?.id === list.id }" :aria-current="selected?.id === list.id || undefined" @click="emit('open', list.id)">
        <span class="playlist-cover" :class="{ mosaic: covers(list).length >= 4 }">
          <template v-if="covers(list).length >= 4"><CoverArt v-for="entry in covers(list)" :key="entry.entryId" :seed="entry.id" :song-id="entry.browserPlayable ? entry.id : undefined" :title="entry.title" size="xl" /></template>
          <CoverArt v-else :seed="list.id" :song-id="firstCover(list)" :title="list.name" size="xl" />
          <span class="card-play"><Icon name="play" :size="18" /></span>
        </span>
        <span class="playlist-card-name">{{ list.name }}</span><span class="muted small">{{ list.entries.length }} 首歌曲</span>
      </button>
      <button v-if="lists.length < MAX_PLAYLISTS" class="playlist-card create-card" :disabled="busy" @click="createRequest++"><span class="playlist-cover"><Icon name="plus" :size="29" /></span><span class="playlist-card-name">新的播放清單</span><span class="muted small">建立你的收藏</span></button>
    </div>
    <p class="muted small limits">{{ lists.length }}/{{ MAX_PLAYLISTS }} 份清單 · 每份最多 {{ MAX_ENTRIES }} 首 · 可重複收藏同一首歌</p>

    <div v-if="selected" class="playlist-detail">
      <div class="detail-hero">
        <span class="playlist-cover detail-cover" :class="{ mosaic: covers(selected).length >= 4 }"><template v-if="covers(selected).length >= 4"><CoverArt v-for="entry in covers(selected)" :key="entry.entryId" :seed="entry.id" :song-id="entry.browserPlayable ? entry.id : undefined" :title="entry.title" size="xl" /></template><CoverArt v-else :seed="selected.id" :song-id="firstCover(selected)" :title="selected.name" size="xl" /></span>
        <div class="detail-info">
          <p class="eyebrow">YOUR PLAYLIST</p>
          <h2>{{ selected.name }}<span class="count">{{ selected.entries.length }}</span></h2>
          <p class="muted small">{{ selected.entries.length }} 首{{ knownSeconds ? ` · 約 ${formatTotal(knownSeconds)}` : '' }} · 版本 {{ selected.revision }}<span v-if="unplayable"> · 瀏覽器會略過 {{ unplayable }} 首無法播放的收藏</span></p>
          <div class="detail-actions">
            <button class="primary" :disabled="busy || !canPlay || !selected.entries.length" @click="emit('play', selected, {})"><Icon name="play" :size="16" />播放全部</button>
            <button class="secondary" :disabled="busy || !canPlay || !selected.entries.length" @click="emit('play', selected, { shuffle: true })"><Icon name="shuffle" :size="16" />隨機播放</button>
            <button class="icon-button outlined" :disabled="busy" aria-label="重新命名清單" title="重新命名" @click="openRename"><Icon name="edit" /></button>
            <button class="icon-button outlined danger" :disabled="busy" aria-label="刪除清單" title="刪除清單" @click="openDelete"><Icon name="trash" /></button>
          </div>
        </div>
      </div>

      <div v-if="selected.entries.length" class="list-toolbar">
        <label class="search-field compact"><Icon name="filter" :size="16" /><span class="sr-only">篩選清單內的歌曲</span><input v-model="filter" type="search" placeholder="在這份清單中尋找…" /></label>
        <label class="sort-select"><Icon name="sort" :size="17" /><span class="sr-only">清單排序方式</span><select v-model="sort" aria-label="清單排序方式"><option v-for="option in playlistSorts" :key="option.key" :value="option.key">{{ option.label }}</option></select><Icon name="down" :size="13" /></label>
        <button v-if="sort !== 'default'" class="secondary save-order" :disabled="busy" @click="saveOrder"><Icon name="save" :size="15" />儲存為此順序</button>
      </div>
      <p v-if="progress" class="notice" role="status"><span class="loading-ring"></span>正在儲存新順序… {{ progress.done }}/{{ progress.total }}</p>
      <p v-else-if="!manualOrder && selected.entries.length" class="sort-hint"><Icon name="grip" :size="14" />{{ filter.trim() ? '篩選中' : '目前是排序檢視' }}，拖曳與上下移動已停用。{{ sort !== 'default' ? '按「儲存為此順序」可寫入清單。' : '' }}</p>

      <ol class="playlist-entries" :class="{ dragging: dragFrom !== null }">
        <li v-for="row in rows" :key="row.entry.entryId" class="playlist-entry" :class="{ 'drop-target': manualOrder && dragOver === row.index && dragFrom !== row.index, 'drop-after': dragFrom !== null && dragFrom < row.index, lifted: dragFrom === row.index, current: row.entry.id === currentId }"
          :draggable="manualOrder && !busy" @dragstart="dragStart($event, row.index)" @dragend="dragEnd" @dragover.prevent="dragOver = row.index" @dragleave="dragOver === row.index && (dragOver = null)" @drop.prevent="manualOrder && drop(row.index)" @dblclick="canPlay && !($event.target as HTMLElement).closest('button') && row.entry.browserPlayable && emit('play', selected, { start: row.index })">
          <span class="drag-handle" :class="{ off: !manualOrder }" aria-hidden="true"><Icon name="grip" :size="16" /></span>
          <span class="entry-index"><span v-if="row.entry.id === currentId && playing" class="equalizer"><i></i><i></i><i></i></span><template v-else>{{ String(row.index + 1).padStart(2, '0') }}</template></span>
          <CoverArt :seed="row.entry.id" :song-id="row.entry.browserPlayable ? row.entry.id : undefined" :title="row.entry.title" size="sm" />
          <div class="entry-title truncate"><strong>{{ row.entry.title }}</strong><span class="muted small">{{ fallbackArtist(row.entry.artist) }}<span v-if="!row.entry.browserPlayable" class="compatibility"> · 此瀏覽器無法播放</span></span></div>
          <span class="duration">{{ formatTime(durations.get(row.entry.id)) }}</span>
          <div class="entry-actions">
            <button class="icon-button" :disabled="busy || !canPlay || !row.entry.browserPlayable" :aria-label="target === 'browser' ? `從 ${row.entry.title} 開始播放` : `${row.entry.title} 下一首播放`" :title="target === 'browser' ? '從這首開始播放' : '下一首播放'" @click="target === 'browser' ? emit('play', selected, { start: row.index }) : emit('enqueue', selected, row.entry, 'next')"><Icon :name="target === 'browser' ? 'play' : 'next'" :size="15" /></button>
            <button class="icon-button" :disabled="busy || !canPlay || !row.entry.browserPlayable" :aria-label="`${row.entry.title} 加入佇列`" title="加入佇列" @click="emit('enqueue', selected, row.entry, 'last')"><Icon name="plus" :size="16" /></button>
            <button class="icon-button" :disabled="busy || !manualOrder || row.index === 0" :aria-label="`${row.entry.title} 上移`" title="上移" @click="emit('move', selected, row.entry, row.index - 1)"><Icon name="up" :size="16" /></button>
            <button class="icon-button" :disabled="busy || !manualOrder || row.index === selected.entries.length - 1" :aria-label="`${row.entry.title} 下移`" title="下移" @click="emit('move', selected, row.entry, row.index + 1)"><Icon name="down" :size="16" /></button>
            <button class="icon-button danger" :disabled="busy" :aria-label="`移除收藏 ${row.entry.title}`" title="從清單移除" @click="emit('removeEntry', selected, row.entry, row.index)"><Icon name="close" :size="17" /></button>
          </div>
        </li>
      </ol>
      <p v-if="selected.entries.length && !rows.length" class="list-end">沒有符合「{{ filter }}」的歌曲</p>
      <div v-if="!selected.entries.length" class="empty-state compact"><span class="empty-icon"><Icon name="list" :size="31" /></span><h3>清單準備好了</h3><p>前往曲庫，按歌曲右側的清單圖示加入這份清單。</p></div>
    </div>
    <div v-else-if="lists.length" class="empty-state compact"><span class="empty-icon"><Icon name="music" :size="31" /></span><h3>選一份清單開始</h3><p>點選上方的清單查看內容、排序或播放。</p></div>

    <NameDialog :request="createRequest" title="建立播放清單" :busy="busy" @submit="value => emit('create', value)" />
    <NameDialog :request="renameRequest" title="重新命名清單" :initial="captured?.name" :busy="busy" @submit="value => captured && emit('rename', captured, value)" />
    <dialog ref="deleteDialog" class="modal"><form @submit.prevent="confirmDelete">
      <button class="icon-button modal-close" type="button" aria-label="關閉對話框" @click="deleteDialog?.close()"><Icon name="close" /></button>
      <span class="form-icon danger-icon"><Icon name="trash" :size="26" /></span><h2>刪除這份清單？</h2>
      <p class="muted">將刪除「{{ captured?.name }}」及其中的 {{ captured?.entries.length ?? 0 }} 首收藏，曲庫歌曲不會被刪除。</p>
      <div class="modal-actions"><button class="secondary" type="button" @click="deleteDialog?.close()">取消</button><button class="danger-button" :disabled="busy" type="submit">確認刪除</button></div>
    </form></dialog>
  </section>
</template>
