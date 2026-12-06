<script setup lang="ts">
// The last run's problems of every target scanned (the review's I2): what a pair could not read though it was scanned, such as
// the standalone scan without the discovery role's RDS actions, or an idle share CloudWatch did not answer. A failed target
// says its own error in the run's card. A text many targets say is one line (discovery.ts runProblemLines).
import { computed } from 'vue';
import type { RunTarget } from '@dormeto/discovery/types';
import { runProblemLines } from '../discovery';

const props = defineProps<{ targets: RunTarget[] }>();
const lines = computed(() => runProblemLines(props.targets));
</script>

<template>
  <v-alert v-if="lines.length" data-test="run-problems" type="warning" variant="tonal" density="compact" class="mt-4">
    <div class="text-body-medium mb-1">The last run read these accounts and regions without all it should:</div>
    <ul class="dm-run-problems">
      <li v-for="l in lines" :key="l.key" data-test="run-problem" class="text-body-medium">{{ l.text }}</li>
    </ul>
  </v-alert>
</template>

<style scoped>
.dm-run-problems { padding-left: 18px; }
</style>
