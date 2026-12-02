<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import Icon from './Icon.vue';
/** Shared create/rename dialog. `request` increments to open it with a fresh value. */
const props = defineProps<{ request: number; title: string; initial?: string; hint?: string; busy?: boolean }>();
const emit = defineEmits<{ submit: [name: string] }>();
const dialog = ref<HTMLDialogElement>();
const name = ref('');
watch(() => props.request, async value => {
  if (!value) return;
  name.value = props.initial ?? '';
  await nextTick(); dialog.value?.showModal();
}, { immediate: true });
function submit() { const value = name.value.trim(); if (!value) return; emit('submit', value); dialog.value?.close(); }
</script>
<template>
  <dialog ref="dialog" class="modal"><form @submit.prevent="submit">
    <button class="icon-button modal-close" type="button" aria-label="關閉對話框" @click="dialog?.close()"><Icon name="close" /></button>
    <span class="form-icon"><Icon name="list" :size="26" /></span>
    <h2>{{ title }}</h2>
    <p v-if="hint" class="muted">{{ hint }}</p>
    <label>清單名稱<input v-model="name" autofocus required maxlength="60" placeholder="例如：今晚的背景音樂" /></label>
    <div class="modal-actions"><button class="secondary" type="button" @click="dialog?.close()">取消</button><button class="primary" :disabled="busy || !name.trim()" type="submit">儲存</button></div>
  </form></dialog>
</template>
