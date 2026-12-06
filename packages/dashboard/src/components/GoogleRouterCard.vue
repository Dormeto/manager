<script setup lang="ts">
// A Google Cloud router's commands: the manager installs, upgrades and uninstalls AWS routers, but a Google Cloud router is
// installed by the CLI, which checks and changes the project's IAM policy itself. So no button here: the commands, and the
// router's controller in the console. Its upgrade is the API's verdict (router upgrade design 2026-12-06 §6.3): the manager's
// (administrators have the button beside the version; nobody is shown a CLI upgrade command then, the install command being
// the reinstall of the version it runs) or the CLI's, with the verdict's sentence and its command in place of the install command.
import { computed } from 'vue';
import { mdiConsoleLine, mdiOpenInNew } from '@mdi/js';
import { controllerConsoleUrl, installCommand, sentenceAndCommand, uninstallCommand } from '../google';
import { atLeast } from '../format';
import { cliUpgradeText, googleUpgradeTo } from '../router-actions';
import { useSession } from '../stores/session';
import type { RouterInfo } from '../types';

// pinned: the router version this manager pins; the install command carries it while the router is behind: its version below
// the pinned one, or too old to report whatever its version (the API's refusal router_too_old, its version perhaps unknown).
const props = defineProps<{ router: RouterInfo; pinned: string | null }>();
const project = computed(() => props.router.account ?? '');
const behind = computed(() => Boolean(props.pinned && (props.router.refusal === 'router_too_old' || (props.router.version && !atLeast(props.router.version, props.pinned)))));
const session = useSession();
// The manager upgrades it (administrators have the button), or the CLI does, as the verdict's sentence says.
const fromManager = computed(() => googleUpgradeTo(props.router) !== null);
const install = computed(() => installCommand(project.value, props.router.region, fromManager.value ? props.router.version ?? null : behind.value ? props.pinned : null));
const cli = computed(() => {
  const text = cliUpgradeText(props.router);
  return text ? sentenceAndCommand(text) : null;
});
</script>

<template>
  <v-card data-test="gcp-router">
    <v-card-item>
      <template #prepend><v-avatar color="primary" variant="tonal" rounded="lg" size="34"><v-icon :icon="mdiConsoleLine" size="19" /></v-avatar></template>
      <v-card-title>Install and uninstall</v-card-title>
      <v-card-subtitle class="text-wrap">A Google Cloud router is {{ fromManager ? 'installed and uninstalled' : 'installed, upgraded and uninstalled' }} with the Dormeto CLI, in a terminal signed in to the project.</v-card-subtitle>
    </v-card-item>
    <v-card-text class="pt-2 text-body-medium">
      <div v-if="fromManager" data-test="gcp-upgrade" class="mb-3">{{ session.isAdmin ? 'The manager upgrades this router: Upgrade, beside its version.' : 'An administrator upgrades this router from the manager.' }}</div>
      <template v-if="cli">
        <div data-test="gcp-upgrade" class="mb-1">{{ cli.sentence }}</div>
        <code v-if="cli.command" data-test="gcp-install" class="dm-cmd">{{ cli.command }}</code>
      </template>
      <template v-else>
        <div class="mb-1">{{ fromManager ? 'Reinstall the version it runs' : behind ? `Upgrade to ${pinned}` : 'Install, or reinstall' }}</div>
        <code data-test="gcp-install" class="dm-cmd">{{ install }}</code>
      </template>
      <div class="mt-3 mb-1">Uninstall (after offboarding its workloads)</div>
      <code data-test="gcp-uninstall" class="dm-cmd">{{ uninstallCommand(project, router.region) }}</code>
      <div class="mt-3">
        <a data-test="gcp-controller" :href="controllerConsoleUrl(project, router.region)" target="_blank" rel="noopener">Its controller in the Google Cloud console<v-icon :icon="mdiOpenInNew" size="x-small" class="ml-1" /></a>
      </div>
    </v-card-text>
  </v-card>
</template>

<style scoped>
.dm-cmd { display: block; padding: 8px 12px; border-radius: 10px; overflow-wrap: anywhere; font: 500 0.82rem/1.5 var(--dm-mono); background: rgba(var(--v-theme-on-surface), 0.05); }
</style>
