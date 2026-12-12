<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { MAX_VOLUME_PERCENT } from '../../../contracts/index';
import Icon from './Icon.vue';
import CoverArt from './CoverArt.vue';
import { formatTime, fallbackArtist } from '../features/format';

const props = defineProps<{
  title?: string; trackId?: string; coverId?: string; artist?: string | null;
  playing: boolean; loading: boolean; position: number; receivedAt: number; duration?: number | null;
  volume: number; repeat: 'off' | 'one' | 'all'; target: 'discord' | 'browser'; canControl: boolean;
  canCancel: boolean; hasPrevious: boolean; queueCount: number; queueOpen: boolean;
  busy: boolean; urgentBusy: boolean; shuffled: boolean;
}>();
const emit = defineEmits<{
  toggle: []; previous: []; next: []; restart: []; stop: []; seek: [seconds: number]; volume: [percent: number];
  repeat: []; shuffle: []; queue: []; target: [value: 'discord' | 'browser'];
}>();
const draftPosition = ref<number>();
const draftVolume = ref<number>();
const now = ref(performance.now());
const isDiscord = computed(() => props.target === 'discord');
const cancelMode = computed(() => props.loading || (props.busy && !props.title));
const seekable = computed(() => !!props.duration && props.duration > 0 && props.canControl && !props.loading);
const visibleVolume = computed(() => draftVolume.value ?? props.volume);
const visiblePosition = computed(() => {
  if (draftPosition.value != null) return draftPosition.value;
  const extra = isDiscord.value && props.playing ? Math.max(0, (now.value - props.receivedAt) / 1000) : 0;
  return Math.min(props.position + extra, props.duration || Infinity);
});
const repeatName = computed(() => ({ one: '單曲', all: '全部', off: '關閉' })[props.repeat]);
const toggleLabel = computed(() => cancelMode.value ? '停止載入' : props.playing ? '暫停' : '繼續播放');

// Only this component ticks. Elapsed time is relative to local receipt, independent of server clock skew.
watch(() => isDiscord.value && props.playing, (active, _previous, cleanup) => {
  if (!active) return;
  now.value = performance.now();
  const tick = setInterval(() => { now.value = performance.now(); }, 500);
  cleanup(() => clearInterval(tick));
}, { immediate: true });
watch([() => props.trackId, () => props.target], () => {
  draftPosition.value = draftVolume.value = undefined;
});

function valueOf(event: Event) { return (event.target as HTMLInputElement).valueAsNumber; }
function previewVolume(event: Event) {
  draftVolume.value = valueOf(event);
  if (!isDiscord.value) emit('volume', draftVolume.value);
}
function commitVolume(event: Event) {
  const value = valueOf(event);
  if (isDiscord.value || draftVolume.value !== value) emit('volume', value);
  draftVolume.value = undefined;
}
function seek(event: Event) {
  const value = valueOf(event);
  draftPosition.value = undefined;
  if (props.duration && value < props.duration) emit('seek', value);
  else if (props.duration) emit('seek', Math.max(0, props.duration - 0.1));
}
</script>
<template>
  <footer class="player-bar" aria-label="音樂播放器">
    <div class="now-playing">
      <CoverArt v-if="title" class="now-art" :seed="trackId ?? title" :song-id="coverId" :title="title" size="md" :playing="playing" />
      <span v-else class="now-art empty"><Icon name="music" :size="22" /></span>
      <div class="truncate">
        <strong :title="title">{{ title || (cancelMode ? '正在載入歌曲…' : '準備聽點音樂？') }}</strong>
        <span>{{ loading ? '正在緩衝…' : title ? fallbackArtist(artist) : '選擇一首歌曲，開始你的音樂時光' }}</span>
      </div>
    </div>
    <div class="player-center">
      <div class="transport">
        <button class="icon-button side-control" :class="{ enabled: shuffled }" :disabled="!canControl || busy"
          aria-label="隨機排列待播" :aria-pressed="shuffled" title="隨機排列待播" @click="emit('shuffle')"><Icon name="shuffle" :size="17" /></button>
        <button class="icon-button skip" :disabled="!canControl || !hasPrevious || busy" aria-label="上一首" @click="emit('previous')">
          <Icon name="previous" :size="20" />
        </button>
        <button class="main-play" :disabled="cancelMode ? !canCancel || urgentBusy : !canControl || !title || busy"
          :aria-label="toggleLabel" :title="toggleLabel" @click="cancelMode ? emit('stop') : emit('toggle')">
          <Icon v-if="cancelMode" name="stop" :size="17" /><Icon v-else :name="playing ? 'pause' : 'play'" :size="20" />
        </button>
        <button class="icon-button skip" :disabled="!canCancel || (!title && !loading && !busy) || urgentBusy"
          aria-label="下一首" @click="emit('next')"><Icon name="next" :size="20" /></button>
        <button class="icon-button side-control" :class="{ enabled: repeat !== 'off' }" :disabled="!canControl || busy"
          :aria-label="`循環模式：${repeatName}，按一下切換`" title="切換循環模式" @click="emit('repeat')">
          <Icon name="repeat" :size="17" /><span v-if="repeat === 'one'" class="repeat-one">1</span>
        </button>
      </div>
      <div class="progress-row">
        <span>{{ formatTime(visiblePosition) }}</span>
        <input class="range progress" type="range" aria-label="播放進度" :disabled="!seekable || busy"
          min="0" :max="duration || 1" step="0.1" :value="visiblePosition" :aria-valuetext="formatTime(visiblePosition)"
          :style="{ '--fill': `${duration ? visiblePosition / duration * 100 : 0}%` }"
          @input="draftPosition = valueOf($event)" @change="seek" @pointercancel="draftPosition = undefined" @blur="draftPosition = undefined" />
        <span>{{ formatTime(duration) }}</span>
      </div>
    </div>
    <div class="player-extra">
      <button class="icon-button extra-control" :disabled="!canControl || !title || busy" aria-label="重播目前歌曲"
        title="重播目前歌曲" @click="emit('restart')"><Icon name="restart" :size="17" /></button>
      <button class="icon-button extra-control" :disabled="!canCancel || (!title && !loading && !busy) || urgentBusy"
        aria-label="停止播放" title="停止播放" @click="emit('stop')"><Icon name="stop" :size="16" /></button>
      <button class="device-indicator" :aria-label="isDiscord ? '切換到此瀏覽器播放' : '切換到 Discord 語音播放'"
        @click="emit('target', isDiscord ? 'browser' : 'discord')">
        <Icon :name="isDiscord ? 'discord' : 'browser'" :size="18" /><span>{{ isDiscord ? 'Discord' : '瀏覽器' }}</span>
      </button>
      <label class="volume-control">
        <Icon name="volume" :size="18" />
        <input class="range" type="range" min="0" :max="MAX_VOLUME_PERCENT" :value="visibleVolume"
          aria-label="音量" :aria-valuetext="`${visibleVolume}%`" :disabled="!canControl || busy"
          :style="{ '--fill': `${visibleVolume / MAX_VOLUME_PERCENT * 100}%` }"
          @input="previewVolume" @change="commitVolume" @pointercancel="draftVolume = undefined" @blur="draftVolume = undefined" />
        <span class="volume-value" aria-hidden="true">{{ visibleVolume }}%</span>
      </label>
      <button class="icon-button queue-toggle" :class="{ enabled: queueOpen }" aria-label="切換待播佇列"
        :aria-expanded="queueOpen" @click="emit('queue')">
        <Icon name="queue" :size="21" /><span v-if="queueCount" class="queue-number">{{ queueCount }}</span>
      </button>
    </div>
  </footer>
</template>
