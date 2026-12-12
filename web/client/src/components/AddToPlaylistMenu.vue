<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref } from 'vue';
import Icon from './Icon.vue';
import { MAX_ENTRIES, MAX_PLAYLISTS, type PlaylistSummary } from '../features/playlists';

/**
 * Popover replacing the hidden native <select>: it shows which lists already hold the
 * song(s) and offers creating a list on the spot.
 */
const props = defineProps<{ lists: PlaylistSummary[]; songIds: string[]; label: string; disabled?: boolean; compact?: boolean; text?: string }>();
const emit = defineEmits<{ add: [listId: string]; create: [] }>();
const open = ref(false);
const above = ref(false);
const root = ref<HTMLElement>();
const menu = ref<HTMLElement>();

const contains = (list: PlaylistSummary) => props.songIds.length > 0 && props.songIds.every(id => list.entries.some(entry => entry.id === id));
const full = (list: PlaylistSummary) => list.entries.length >= MAX_ENTRIES;

function outside(event: PointerEvent) { if (!root.value?.contains(event.target as Node)) close(); }
function onKey(event: KeyboardEvent) {
  if (event.key === 'Escape') { close(); root.value?.querySelector<HTMLButtonElement>('.menu-trigger')?.focus(); return; }
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const items = [...(menu.value?.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)') ?? [])];
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  items[(at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
}
function positionMenu() {
  const anchor = root.value?.getBoundingClientRect();
  const panel = menu.value;
  if (!anchor || !panel) return;
  const top = document.querySelector('.topbar')?.getBoundingClientRect().bottom ?? 0;
  const bottom = document.querySelector('.player-bar')?.getBoundingClientRect().top ?? window.innerHeight;
  const before = anchor.top - top - 14;
  const after = bottom - anchor.bottom - 14;
  above.value = after < panel.scrollHeight && before > after;
  panel.style.maxHeight = Math.max(0, above.value ? before : after) + 'px';
  // The bulk-add button can sit on the left of a very narrow toolbar.
  panel.style.right = Math.min(0, anchor.right - panel.offsetWidth - 12) + 'px';
}
async function toggle() {
  if (open.value) { close(); return; }
  open.value = true;
  document.addEventListener('pointerdown', outside, true);
  window.addEventListener('resize', positionMenu);
  await nextTick();
  positionMenu();
  await nextTick();
  menu.value?.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')?.focus();
}
function close() {
  if (!open.value) return;
  open.value = false;
  document.removeEventListener('pointerdown', outside, true);
  window.removeEventListener('resize', positionMenu);
}
function pick(list: PlaylistSummary) { emit('add', list.id); close(); }
function create() { emit('create'); close(); }
onBeforeUnmount(close);
</script>
<template>
  <div ref="root" class="menu-anchor" @keydown="onKey">
    <button class="menu-trigger" :class="compact ? 'icon-button' : 'secondary'" type="button" :disabled="disabled" :aria-label="label" :title="compact ? '加入播放清單' : undefined" aria-haspopup="menu" :aria-expanded="open" @click="toggle">
      <Icon name="list" :size="compact ? 17 : 16" /><span v-if="!compact">{{ text ?? '加入清單' }}</span>
    </button>
    <div v-if="open" ref="menu" class="popover" :class="{ above }" role="menu" :aria-label="label">
      <p class="popover-title">加入播放清單</p>
      <div class="popover-scroll">
        <button v-for="list in lists" :key="list.id" role="menuitem" type="button" :disabled="full(list)" @click="pick(list)">
          <span class="popover-name truncate">{{ list.name }}</span>
          <span v-if="contains(list)" class="popover-badge"><Icon name="check" :size="12" />已收藏</span>
          <span v-else class="popover-meta">{{ full(list) ? '已滿' : `${list.entries.length} 首` }}</span>
        </button>
        <p v-if="!lists.length" class="popover-empty">還沒有播放清單</p>
      </div>
      <button class="popover-create" role="menuitem" type="button" :disabled="lists.length >= MAX_PLAYLISTS" @click="create"><Icon name="plus" :size="15" />{{ lists.length >= MAX_PLAYLISTS ? `最多 ${MAX_PLAYLISTS} 份清單` : '建立新清單並加入' }}</button>
    </div>
  </div>
</template>
