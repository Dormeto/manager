<script setup lang="ts">
// A workload's fallback types (R7b), as a comma-separated text: the onboarding dialog's field and a workload's settings
// dialog's, with its cloud's words, hint and rule. `optional` marks the label where leaving it empty sets none.
import { computed } from 'vue';
import type { Cloud } from '@dormeto/fleet/clouds';
import { cloudWords } from '../cloud-words';
import { fallbackTypesOf, fallbackTypesRule } from '../fallback-types';

const props = defineProps<{ modelValue: string; cloud?: Cloud | null; optional?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [string] }>();
const words = computed(() => cloudWords(props.cloud));
const label = computed(() => `Fallback ${words.value.types}${props.optional ? ' (optional)' : ''}`);
const rule = (text: string) => fallbackTypesRule(fallbackTypesOf(text ?? ''), props.cloud);
</script>

<template>
  <v-text-field :model-value="modelValue" :label="label" :rules="[rule]" :hint="words.fallbacksHint" persistent-hint @update:model-value="emit('update:modelValue', $event ?? '')" />
</template>
