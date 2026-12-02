<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import { coverGlyph, coverHue, coverUrl } from '../features/format';

/**
 * Shows the song's embedded cover when music_server has one; the generated colour + glyph
 * underneath is both the placeholder while loading and the fallback when there is none.
 */
const props = defineProps<{ seed: string; title?: string; songId?: string; size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'; playing?: boolean }>();
const hue = computed(() => coverHue(props.seed));
const glyph = computed(() => coverGlyph(props.title ?? props.seed));
const src = computed(() => props.songId && !missing.has(props.songId) ? coverUrl(props.songId) : undefined);
const loaded = ref(false);
watch(src, () => { loaded.value = !!src.value && seen.has(src.value); }, { immediate: true });
function onLoad() { loaded.value = true; if (src.value) seen.add(src.value); }
function onError() { if (props.songId) missing.add(props.songId); }
</script>
<script lang="ts">
// Shared for the page lifetime: a 404 is not retried by every row that shows the song.
const missing = reactive(new Set<string>());
const seen = new Set<string>();
</script>
<template>
  <span class="cover-art" :class="[`cover-${size ?? 'md'}`, { playing, 'has-image': loaded }]" :style="{ '--hue': hue }" aria-hidden="true">
    <span class="cover-glyph">{{ glyph }}</span>
    <img v-if="src" class="cover-img" :class="{ ready: loaded }" :src="src" alt="" loading="lazy" decoding="async" draggable="false" @load="onLoad" @error="onError" />
    <span v-if="playing" class="equalizer"><i></i><i></i><i></i></span>
  </span>
</template>
