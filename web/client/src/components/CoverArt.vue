<script lang="ts">
// Native image lazy loading alone can prefetch dozens of large embedded covers ahead of the viewport.
const missing = new Map<string, number>();
const waiting = new WeakMap<Element, () => void>();
const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    observer?.unobserve(entry.target);
    waiting.get(entry.target)?.();
    waiting.delete(entry.target);
  }
}, { rootMargin: '96px' });
</script>
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { coverGlyph, coverHue, coverUrl } from '../features/format';

const props = defineProps<{ seed: string; title?: string; songId?: string; size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'; playing?: boolean }>();
const hue = computed(() => coverHue(props.seed));
const glyph = computed(() => coverGlyph(props.title ?? props.seed));
const root = ref<HTMLElement>();
const visible = ref(!observer);
const loaded = ref(false);
const src = computed(() => {
  if (!visible.value || !props.songId || (missing.get(props.songId) ?? 0) > Date.now()) return;
  return coverUrl(props.songId);
});
watch(src, () => { loaded.value = false; });
function onError() {
  if (!props.songId) return;
  missing.set(props.songId, Date.now() + 60_000);
  if (missing.size > 1000) missing.delete(missing.keys().next().value!);
}
onMounted(() => {
  if (!root.value || !observer) return;
  waiting.set(root.value, () => { visible.value = true; });
  observer.observe(root.value);
});
onBeforeUnmount(() => {
  if (root.value) { observer?.unobserve(root.value); waiting.delete(root.value); }
});
</script>
<template>
  <span ref="root" class="cover-art" :class="[`cover-${size ?? 'md'}`, { playing, 'has-image': loaded }]" :style="{ '--hue': hue }" aria-hidden="true">
    <span class="cover-glyph">{{ glyph }}</span>
    <img v-if="src" :key="src" class="cover-img" :class="{ ready: loaded }" :src="src" alt="" fetchpriority="low"
      decoding="async" draggable="false" @load="loaded = true" @error="onError" />
    <span v-if="playing" class="equalizer"><i></i><i></i><i></i></span>
  </span>
</template>
