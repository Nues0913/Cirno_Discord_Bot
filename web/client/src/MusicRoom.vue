<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import Icon from './components/Icon.vue';
import CoverArt from './components/CoverArt.vue';
import NameDialog from './components/NameDialog.vue';
import PlayerBar from './components/PlayerBar.vue';
import QueuePanel from './components/QueuePanel.vue';
import CatalogPage from './pages/CatalogPage.vue';
import PlaylistsPage from './pages/PlaylistsPage.vue';
import SettingsPage from './pages/SettingsPage.vue';
import { useCatalog, type Song } from './features/catalog';
import { MAX_PLAYLISTS, usePlaylists, type Playlist, type PlaylistEntry } from './features/playlists';
import { useBrowserPlayer } from './features/browserPlayer';
import { useDiscordPlayer } from './features/discordPlayer';
import type { AuthUser } from './features/auth';

const props = defineProps<{ user: AuthUser; authBusy: boolean; authError: string }>();
const emit = defineEmits<{ logout: []; password: [current: string, next: string] }>();
type Page = 'library' | 'search' | 'playlists' | 'settings';
const page = ref<Page>('library');
const target = ref<'discord' | 'browser'>('discord');
const queueOpen = ref(false);
const toast = ref<{ message: string; action?: { label: string; run: () => void } } | null>(null);
const createRequest = ref(0);
const pendingCreateSongs = ref<string[]>([]);
const catalog = useCatalog();
const playlists = usePlaylists();
const browser = useBrowserPlayer();
const discord = useDiscordPlayer();
let toastTimer: ReturnType<typeof setTimeout> | undefined;

const isDiscord = computed(() => target.value === 'discord');
const current = computed(() => isDiscord.value ? discord.snapshot.value?.current?.track : browser.current.value);
const playing = computed(() => isDiscord.value ? discord.snapshot.value?.status === 'playing' : !!browser.current.value && !browser.paused.value);
const busy = computed(() => isDiscord.value && discord.busy.value);
const canControl = computed(() => isDiscord.value ? discord.canControl.value : true);
const canCancel = computed(() => isDiscord.value ? !!discord.snapshot.value && (discord.snapshot.value.canControl || discord.snapshot.value.canPlay) : !!browser.current.value);
const canPlay = computed(() => isDiscord.value ? discord.canPlay.value : true);
const duration = computed(() => isDiscord.value ? discord.snapshot.value?.durationSeconds : browser.duration.value);
const position = computed(() => isDiscord.value ? discord.snapshot.value?.elapsedSeconds ?? 0 : browser.position.value);
const volume = computed(() => isDiscord.value ? discord.pendingVolume.value ?? discord.snapshot.value?.volume ?? 75 : browser.volume.value);
const repeat = computed(() => isDiscord.value ? discord.snapshot.value?.repeat ?? 'off' : browser.repeat.value);
const pending = computed(() => isDiscord.value
  ? (discord.snapshot.value?.pending ?? []).map((entry, index) => ({ key: `${discord.snapshot.value?.queueRevision}-${index}`, id: entry.track.id, cover: entry.track.source === 'remote' ? entry.track.id : undefined, title: entry.track.title, artist: entry.track.artist }))
  : browser.pending.value);
/** Only same-library songs have a cover endpoint; legacy local tracks keep the generated art. */
const coverId = computed(() => current.value && (!('source' in current.value) || current.value.source === 'remote') ? current.value.id : undefined);
const context = computed(() => discord.contexts.value.find(value => value.guildId === discord.guildId.value));
const playbackError = computed(() => isDiscord.value ? discord.error.value : browser.error.value);
/** Durations known from the loaded catalog, used to sort and total playlist entries. */
const durations = computed(() => new Map(catalog.songs.value.map(song => [song.id, song.durationSeconds])));

const pageTitle = computed(() => ({ library: '曲庫', search: '搜尋', playlists: '我的清單', settings: '設定' })[page.value]);

function notify(message: string, action?: { label: string; run: () => void }) {
  toast.value = { message, action }; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, action ? 7_000 : 4_000);
}
function navigate(value: Page) {
  if (window.innerWidth < 1400) queueOpen.value = false;
  page.value = value;
  window.scrollTo(0, 0);
  if (value === 'library' && catalog.query.value) catalog.search('');
  if (value === 'search') void nextTick(() => document.querySelector<HTMLInputElement>('.search-field input')?.focus());
}
function shuffled<T>(items: readonly T[]) {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index--) { const to = Math.floor(Math.random() * (index + 1)); [copy[index], copy[to]] = [copy[to]!, copy[index]!]; }
  return copy;
}

async function playSong(song: Song) {
  if (!isDiscord.value) browser.playSong(song);
  else {
    const alreadyPlaying = !!discord.snapshot.value?.current;
    if (await discord.command('enqueue', { songIds: [song.id], position: 'last' })) notify(alreadyPlaying ? `「${song.title}」已加入待播佇列。` : `正在 Discord 播放「${song.title}」。`);
  }
}
/** Plays several songs: the browser replaces its queue, Discord appends to the shared one. */
async function playMany(songs: Song[], shuffle: boolean) {
  const order = (shuffle ? shuffled(songs) : songs).slice(0, 100);
  if (!order.length) return;
  if (!isDiscord.value) {
    browser.playSong(order[0]!);
    browser.enqueueSongs(order.slice(1));
    browser.shuffled.value = shuffle;
    notify(`正在播放 ${order.length} 首${shuffle ? '（隨機）' : ''}。`);
    return;
  }
  if (await discord.command('enqueue', { songIds: order.map(song => song.id), position: 'last' })) notify(`已將 ${order.length} 首加入 Discord 待播佇列${shuffle ? '（隨機）' : ''}。`);
}
async function enqueue(songs: Array<Pick<Song, 'id' | 'title' | 'artist'>>, where: 'last' | 'next') {
  const batch = songs.slice(0, 100);
  if (!batch.length) return;
  if (!isDiscord.value) {
    const added = browser.enqueueSongs(batch, where);
    if (!added) return;
    batch.length = added;
  }
  else if (!await discord.command('enqueue', { songIds: batch.map(song => song.id), position: where })) return;
  const what = batch.length === 1 ? `「${batch[0]!.title}」` : `${batch.length} 首`;
  notify(where === 'next' ? `${what}將在下一首播放。` : `${what}已加入待播佇列。`);
}
async function playPlaylist(list: Playlist, options: { start?: number; shuffle?: boolean } = {}) {
  if (!isDiscord.value) {
    const skipped = browser.playPlaylist(list.entries, options);
    if (skipped) notify(`已略過 ${skipped} 首此瀏覽器無法播放的收藏。`);
    return;
  }
  if (options.shuffle || options.start != null) {
    // Shuffled or partial plays need explicit song ids; legacy local entries cannot be sent that way.
    const source = options.start != null ? list.entries.slice(options.start) : list.entries;
    const ids = source.filter(entry => entry.browserPlayable).map(entry => entry.id);
    const order = (options.shuffle ? shuffled(ids) : ids).slice(0, 100);
    if (!order.length) { notify('這些收藏無法以歌曲方式加入 Discord 佇列。'); return; }
    if (await discord.command('enqueue', { songIds: order, position: 'last' })) {
      const skipped = source.length - order.length;
      notify(`已將 ${order.length} 首${options.shuffle ? '隨機' : ''}加入 Discord 待播佇列${skipped ? `，略過 ${skipped} 首` : ''}。`);
    }
    return;
  }
  if (await discord.command('enqueue', { playlistId: list.id, position: 'last' })) notify(`已將「${list.name}」加入 Discord 待播佇列。`);
}
function enqueueEntry(_list: Playlist, entry: PlaylistEntry, where: 'last' | 'next') {
  void enqueue([{ id: entry.id, title: entry.title, artist: entry.artist }], where);
}
async function addToPlaylist(songIds: string[], id: string) {
  const list = playlists.lists.value.find(value => value.id === id);
  if (!list || !songIds.length) return;
  const duplicates = songIds.filter(songId => list.entries.some(entry => entry.id === songId)).length;
  const result = await playlists.add(list, songIds);
  if (!result) return;
  const added = result.entries.length - list.entries.length;
  const what = added === 1 && songIds.length === 1 ? '' : ` ${added} 首`;
  notify(`已收藏${what}到「${list.name}」${duplicates ? `（其中 ${duplicates} 首原本就在清單中）` : ''}。`, { label: '查看', run: () => { page.value = 'playlists'; void playlists.open(list.id); } });
}
function requestCreate(songIds: string[] = []) { pendingCreateSongs.value = songIds; createRequest.value++; }
async function createPlaylist(name: string) {
  const songIds = pendingCreateSongs.value; pendingCreateSongs.value = [];
  const created = await playlists.create(name, songIds);
  if (!created) return;
  if (songIds.length) notify(`已建立「${created.name}」並收藏 ${created.entries.length} 首。`, { label: '查看', run: () => { page.value = 'playlists'; } });
  else { page.value = 'playlists'; notify(`已建立「${created.name}」。`); }
}
async function removeEntry(list: Playlist, entry: PlaylistEntry, index: number) {
  const result = await playlists.removeEntry(list, entry);
  if (!result) return;
  // Undo re-adds the song; only same-library songs can be re-added by id.
  notify(`已從「${list.name}」移除「${entry.title}」。`, entry.browserPlayable
    ? { label: '復原', run: () => { void playlists.restore(list.id, entry.id, index + 1).then(ok => { if (ok) notify(`已復原「${entry.title}」。`); }); } }
    : undefined);
}
async function reorder(list: Playlist, ids: string[]) {
  if (await playlists.reorder(list, ids)) notify(`「${list.name}」已依新順序儲存。`);
}
function setTarget(value: 'discord' | 'browser') {
  if (value === target.value) return;
  if (value === 'discord') { browser.pause(); browser.releaseMedia(); }
  else if (discord.snapshot.value?.current) notify('Discord 語音仍在播放；瀏覽器使用自己的佇列。');
  target.value = value;
}
function control(action: string, fields: Record<string, unknown> = {}) {
  if (isDiscord.value) {
    if (action === 'volume') void discord.setVolume(Number(fields.percent));
    else void discord.command(action, fields);
    return;
  }
  switch (action) {
    case 'pause': browser.pause(); break;
    case 'resume': void browser.play(); break;
    case 'skip': browser.next(); break;
    case 'previous': browser.previous(); break;
    case 'restart': browser.restart(); break;
    case 'stop': browser.stop(); break;
    case 'seek': browser.seek(Number(fields.seconds)); break;
    case 'volume': browser.setVolume(Number(fields.percent)); break;
    case 'repeat': browser.repeat.value = fields.mode as 'off' | 'one' | 'all'; break;
    case 'shuffle': browser.toggleShuffle(); break;
    case 'clear': browser.clear(); break;
  }
}
function cycleRepeat() { const modes = ['off', 'all', 'one'] as const; control('repeat', { mode: modes[(modes.indexOf(repeat.value) + 1) % modes.length] }); }
function moveQueue(from: number, to: number) { if (isDiscord.value) void discord.command('move', { from: from + 1, to: to + 1 }); else browser.move(from, to); }
function removeQueue(index: number) { if (isDiscord.value) void discord.command('remove', { position: index + 1 }); else browser.remove(index); }
function typing(target: EventTarget | null) {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement || (target instanceof HTMLElement && target.isContentEditable);
}
function keyboard(event: KeyboardEvent) {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || document.querySelector('dialog[open]')) return;
  if (event.key === '/' && !typing(event.target)) {
    event.preventDefault(); navigate('search');
  } else if (event.key === ' ' && !typing(event.target) && !(event.target instanceof HTMLButtonElement) && current.value && canControl.value && !busy.value) {
    event.preventDefault(); control(playing.value ? 'pause' : 'resume');
  } else if (event.key === 'Escape' && queueOpen.value && !typing(event.target)) queueOpen.value = false;
}
watch(() => playlists.selected.value?.id, id => { if (id) page.value = 'playlists'; });
onMounted(() => {
  void catalog.load(true); void playlists.refresh(); void discord.refreshContexts();
  queueOpen.value = window.innerWidth >= 1400;
  document.addEventListener('keydown', keyboard);
});
onBeforeUnmount(() => { clearTimeout(toastTimer); catalog.dispose(); playlists.dispose(); browser.dispose(); discord.dispose(); document.removeEventListener('keydown', keyboard); });
</script>
<template>
  <div class="music-room" :class="{ 'queue-is-open': queueOpen }">
    <aside class="sidebar" aria-label="主要導覽">
      <a class="brand" href="/web/" @click.prevent="navigate('library')"><span class="brand-mark"><Icon name="snow" :size="24" /></span><span>CIRNO<span class="brand-sub">MUSIC ROOM</span></span></a>
      <span class="nav-label">你的音樂室</span>
      <nav>
        <button :class="{ active: page === 'library' }" @click="navigate('library')"><Icon name="library" />曲庫<span class="nav-accent"></span></button>
        <button :class="{ active: page === 'search' }" @click="navigate('search')"><Icon name="search" />搜尋<span class="nav-accent"></span></button>
        <button :class="{ active: page === 'playlists' }" @click="navigate('playlists')"><Icon name="list" />我的清單<span class="nav-accent"></span></button>
      </nav>
      <div class="sidebar-playlist-heading"><span class="nav-label">你的播放清單</span><button class="icon-button" aria-label="建立播放清單" title="建立播放清單" :disabled="playlists.lists.value.length >= MAX_PLAYLISTS" @click="requestCreate()"><Icon name="plus" :size="16" /></button></div>
      <div class="sidebar-playlists">
        <button v-for="list in playlists.lists.value" :key="list.id" :class="{ active: page === 'playlists' && playlists.selected.value?.id === list.id }" @click="navigate('playlists'); playlists.open(list.id)">
          <CoverArt :seed="list.id" :song-id="list.entries.find(entry => entry.browserPlayable)?.id" :title="list.name" size="sm" /><span class="sidebar-list-text"><span class="truncate">{{ list.name }}</span><span class="sidebar-list-count">{{ list.entries.length }} 首</span></span>
        </button>
        <p v-if="!playlists.lists.value.length" class="muted small">收藏第一份喜歡的旋律。</p>
      </div>
      <div class="sidebar-bottom">
        <div class="side-note"><Icon name="snow" :size="22" /><p>音樂沒有距離。<br /><span>與朋友共享每個節拍。</span></p></div>
        <button class="settings-nav" :class="{ active: page === 'settings' }" @click="navigate('settings')"><Icon name="settings" />設定</button>
      </div>
    </aside>
    <div class="room-main">
      <header class="topbar">
        <div class="breadcrumb"><span>CIRNO</span><span>/</span>{{ pageTitle }}</div>
        <div class="topbar-actions"><a class="upload-link" href="/web/upload"><Icon name="upload" :size="16" /><span>上傳歌曲</span></a><button class="profile-button" aria-label="開啟帳號設定" @click="navigate('settings')"><span class="avatar">{{ user.discordId.slice(-2) }}</span><span class="account-label">{{ user.discordId }}</span><Icon name="down" :size="12" /></button></div>
      </header>
      <main class="room-content" id="main-content">
        <div class="device-toolbar">
          <div class="device-switch" role="group" aria-label="播放目標"><button :class="{ selected: isDiscord }" :aria-pressed="isDiscord" @click="setTarget('discord')"><Icon name="discord" :size="17" />Discord 語音<span class="recommended-label">主要</span></button><button :class="{ selected: !isDiscord }" :aria-pressed="!isDiscord" @click="setTarget('browser')"><Icon name="browser" :size="17" />此瀏覽器</button></div>
          <div v-if="isDiscord" class="voice-status"><span class="live-dot" :class="{ offline: !discord.connected.value }"></span><label v-if="discord.contexts.value.length > 1"><span class="sr-only">選擇語音所在伺服器</span><select :value="discord.guildId.value" @change="discord.selectGuild(($event.target as HTMLSelectElement).value)"><option v-for="value in discord.contexts.value" :key="value.guildId" :value="value.guildId">{{ value.guildName }} · {{ value.channelName }}</option></select></label><span v-else>{{ context ? `${context.guildName} · ${context.channelName}` : '尚未加入語音頻道' }}</span><button class="icon-button" :disabled="discord.contextBusy.value" aria-label="重新整理語音狀態" @click="discord.refreshContexts()"><Icon name="refresh" :size="16" /></button></div>
        </div>
        <p v-if="isDiscord && !discord.contexts.value.length && !discord.contextBusy.value && !discord.error.value" class="notice voice-notice"><Icon name="discord" :size="18" />請先加入一個 Cirno Bot 可見的 Discord 一般語音頻道，再重新整理語音狀態。</p>
        <p v-if="isDiscord && discord.snapshot.value?.notice" class="notice" role="status">{{ discord.snapshot.value.notice }}</p>
        <p v-if="!isDiscord && browser.gainNotice.value" class="notice" role="status">{{ browser.gainNotice.value }}</p>
        <p v-if="playbackError" class="error" role="alert">{{ playbackError }}</p>
        <p v-if="isDiscord && discord.notice.value" class="notice" role="status">{{ discord.notice.value }}</p>
        <p v-if="page !== 'playlists' && playlists.error.value" class="error" role="alert">{{ playlists.error.value }}</p>
        <CatalogPage v-if="page === 'library' || page === 'search'" :songs="catalog.songs.value" :lists="playlists.lists.value" :query="catalog.query.value" :busy="catalog.busy.value" :error="catalog.error.value" :has-more="!!catalog.cursor.value" :search-mode="page === 'search'" :target="target" :can-play="canPlay" :current-id="current?.id" :playing="playing"
          @search="catalog.search" @more="catalog.load()" @load-all="catalog.loadAll()" @play="playSong" @play-many="playMany" @enqueue="enqueue" @add="addToPlaylist" @create-with="requestCreate" />
        <PlaylistsPage v-else-if="page === 'playlists'" :lists="playlists.lists.value" :selected="playlists.selected.value" :busy="playlists.busy.value" :error="playlists.error.value" :conflict="playlists.conflict.value" :progress="playlists.progress.value" :durations="durations" :target="target" :can-play="canPlay" :current-id="current?.id" :playing="playing"
          @open="playlists.open" @create="name => { pendingCreateSongs = []; void createPlaylist(name); }" @rename="playlists.rename" @remove="playlists.remove" @play="playPlaylist" @enqueue="enqueueEntry" @move="(list, entry, index) => playlists.move(list, entry, index + 1)" @remove-entry="removeEntry" @reorder="reorder" />
        <SettingsPage v-else :id="user.discordId" :busy="authBusy" :error="authError" @password="(currentPassword, next) => emit('password', currentPassword, next)" @logout="emit('logout')" />
      </main>
      <nav class="mobile-nav" aria-label="手機導覽"><button :class="{ active: page === 'library' }" @click="navigate('library')"><Icon name="library" :size="19" /><span>曲庫</span></button><button :class="{ active: page === 'search' }" @click="navigate('search')"><Icon name="search" :size="19" /><span>搜尋</span></button><button :class="{ active: page === 'playlists' }" @click="navigate('playlists')"><Icon name="list" :size="19" /><span>清單</span></button><button :class="{ active: page === 'settings' }" @click="navigate('settings')"><Icon name="settings" :size="19" /><span>設定</span></button></nav>
    </div>
    <button v-if="queueOpen" class="queue-scrim" aria-label="關閉待播佇列" @click="queueOpen = false"></button>
    <QueuePanel :open="queueOpen" :title="current?.title" :artist="current?.artist" :current-id="current?.id" :cover-id="coverId" :pending="pending" :target="target" :can-control="canControl" :busy="busy" :playing="playing" @close="queueOpen = false" @clear="control('clear')" @remove="removeQueue" @move="moveQueue" />
    <PlayerBar :title="current?.title" :artist="current?.artist" :track-id="current?.id" :cover-id="coverId" :playing="playing" :loading="isDiscord ? discord.snapshot.value?.status === 'connecting' : browser.loading.value" :position="position" :received-at="discord.receivedAt.value" :duration="duration" :volume="volume" :repeat="repeat" :target="target" :can-control="canControl" :can-cancel="canCancel" :urgent-busy="isDiscord && discord.urgentBusy.value" :has-previous="isDiscord ? !!discord.snapshot.value?.historyCount || position > 0 : !!browser.current.value" :queue-count="pending.length" :queue-open="queueOpen" :busy="busy" :shuffled="!isDiscord && browser.shuffled.value" @toggle="control(playing ? 'pause' : 'resume')" @previous="control('previous')" @next="control('skip')" @restart="control('restart')" @stop="control('stop')" @seek="seconds => control('seek', { seconds })" @volume="percent => control('volume', { percent })" @repeat="cycleRepeat" @shuffle="control('shuffle')" @queue="queueOpen = !queueOpen" @target="setTarget" />
    <NameDialog :request="createRequest" title="建立播放清單" :hint="pendingCreateSongs.length ? `建立後會收藏已選的 ${pendingCreateSongs.length} 首歌曲。` : undefined" :busy="playlists.busy.value" @submit="createPlaylist" />
    <div v-if="toast" class="toast" role="status"><Icon name="check" :size="18" /><span>{{ toast.message }}</span><button v-if="toast.action" class="toast-action" @click="toast.action.run(); toast = null">{{ toast.action.label }}</button></div>
  </div>
</template>
