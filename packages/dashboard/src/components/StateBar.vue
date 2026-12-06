<script setup lang="ts">
// A workload's time in each state over the last 7 days, from its history (user request): the bar of its Workloads row and
// of its view's header, in the history's colors, awake first and asleep last with the short states between them. Its tooltip gives each state's share of the time with history,
// its time and what it means, the time without history, the hours without requests (discovery), the base cost of what the
// naps stop, what they saved in the last 30 days and a month's saving at that rate (user request). With a title and a
// note, the bar of all workloads. block: as wide as its parent; legend: each state's share under the bar. facts: a Workloads
// row's since when, wake mode and wakes (M37, state.ts' runFacts), a labelled line each after the states, in its name too.
// idleRead: when the hours without requests were read (discovery.ts idleReadText), said after them.
import { computed } from 'vue';
import { idleLine } from '../discovery';
import type { ResourceKind } from '@dormeto/discovery/types';
import { cloudWords } from '../cloud-words';
import { MONTH_HOURS, discountText, type BarSavings } from '../costs';
import { longDuration, stateColor, usd } from '../format';
import { stateLabel } from '../history';
import { stateBrief, weekShares, weekText } from '../state';
import type { Cloud } from '@dormeto/fleet/clouds';

const props = withDefaults(defineProps<{
  states?: { from: string; to: string; totals: Record<string, number> } | null;
  idleHours7d?: number | null;
  requests7d?: number | null;
  idleRead?: string | null;
  resource?: ResourceKind; // a standalone workload's resource kind
  savings?: BarSavings | null;
  title?: string;
  note?: string | null;
  width?: number;
  block?: boolean;
  legend?: boolean;
  height?: number;
  cloud?: Cloud; // the workload's: whose list prices
  facts?: { label: string; value: string }[];
}>(), { states: null, idleHours7d: null, requests7d: null, idleRead: null, savings: null, title: 'Last 7 days', note: null, width: 100, block: false, legend: false, height: 8, cloud: 'aws', facts: () => [] });

// The narrowest a state is drawn, in percent of the bar: a few minutes of waking in a week stay visible.
const MIN_WIDTH = 1;
// A part's share, as the states' are said (a sliver as "<1 %").
const share = (part: number, total: number) => {
  const p = Math.round((100 * part) / total);
  return part > 0 && p < 1 ? '<1 %' : `${p} %`;
};

const unknown = computed(() => props.states?.totals.UNKNOWN ?? 0);
// Awake to asleep, each state's share of the time with history (state.ts: the words a table's export prints too).
const rows = computed(() => {
  const known = weekShares(props.states?.totals ?? {});
  const total = known.reduce((n, r) => n + r.seconds, 0);
  // The short ones drawn at the narrowest width, the others share the rest in proportion.
  const short = known.filter((r) => (100 * r.seconds) / total < MIN_WIDTH);
  const rest = total - short.reduce((n, r) => n + r.seconds, 0);
  return known.map((r) => ({ ...r, width: short.includes(r) ? MIN_WIDTH : (r.seconds / rest) * (100 - MIN_WIDTH * short.length) }));
});
// The legend: each state of 1 % or more, then the shorter ones together.
const legendItems = computed(() => {
  const total = rows.value.reduce((n, r) => n + r.seconds, 0);
  const big = rows.value.filter((r) => r.seconds / total >= 0.01);
  const small = rows.value.filter((r) => r.seconds / total < 0.01);
  return [
    ...big.map((r) => ({ key: r.state, colors: [stateColor(r.state)], label: stateLabel(r.state), share: r.share })),
    ...(small.length ? [{ key: 'short', colors: small.map((r) => stateColor(r.state)), label: small.map((r) => stateLabel(r.state)).join(', '), share: share(small.reduce((n, r) => n + r.seconds, 0), total) }] : []),
  ];
});
const title = computed(() => (rows.value.length
  ? `${props.title}${unknown.value ? ', of the time with history' : ''}`
  : 'No history yet: it starts when the manager first sees the workload.'));
const label = computed(() => [`${props.title}: ${weekText(props.states?.totals)}`, ...props.facts.map((f) => `${f.label}: ${f.value}`)].join('; '));
const base = computed(() => {
  const h = props.savings?.hourly;
  return typeof h === 'number' ? `Base cost of what the naps stop: ${usd(h)} an hour · ${usd(h * MONTH_HOURS)} a month` : null;
});
const saved = computed(() => {
  const s = props.savings?.saved;
  if (!s) return null;
  if (!s.usd && s.unpricedHours) return 'Saved in the last 30 days: not priced yet';
  return `Saved in the last 30 days: about ${usd(s.usd)}${s.unpricedHours ? ', part not priced' : ''}`;
});
const monthly = computed(() => {
  const m = props.savings?.monthly;
  return typeof m === 'number' ? `Estimated saving: about ${usd(m)} a month at that rate` : null;
});
// R9.5: Spot at Spot prices, the discounts when set.
const estimates = computed(() => {
  const words = cloudWords(props.cloud);
  return `Estimates: ${words.name} list prices of what the naps stopped, ${words.spot}${props.savings?.discounts ? `, after discounts (${discountText(props.savings.discounts)})` : ''}, `
    + `for the time asleep the baseline would have run.${words.priceNotes ? ` ${words.priceNotes}` : ''}`;
});
// What the requests went to in the workload's cloud: its target group, or its backend service.
// A standalone workload's (`resource`: its kind): its hours by its default signal (the review's M2).
const idle = computed(() => (typeof props.idleHours7d === 'number' ? idleLine({ idleHours7d: props.idleHours7d, requests7d: props.requests7d, ...(props.resource ? { resource: props.resource } : {}) }, props.cloud) : null));
</script>

<template>
  <div :class="['dm-sb', { 'dm-sb--block': block }]" :style="block ? undefined : { width: `${width}px` }">
    <v-tooltip location="bottom" max-width="600">
      <template #activator="{ props: tip }">
        <div v-bind="tip" data-test="state-bar" class="state-bar" tabindex="0" role="img" :aria-label="label">
          <div :class="['track', { 'track--empty': !rows.length }]" :style="{ height: `${height}px` }">
            <div v-for="(r, i) in rows" :key="r.state" data-test="state-segment" :class="['segment', `bg-${stateColor(r.state)}`]" :style="{ width: `${r.width}%`, '--i': i }" />
          </div>
        </div>
      </template>
      <div class="font-weight-bold mb-1">{{ title }}</div>
      <table v-if="rows.length" class="rows"><tbody>
        <tr v-for="r in rows" :key="r.state">
          <td class="text-no-wrap"><span :class="['swatch', `bg-${stateColor(r.state)}`]" />{{ stateLabel(r.state) }}</td>
          <td class="num text-no-wrap">{{ r.share }}</td>
          <td class="num text-no-wrap">{{ longDuration(r.seconds) }}</td>
          <td class="note">{{ stateBrief(r.state) }}</td>
        </tr>
      </tbody></table>
      <div v-if="rows.length && unknown" class="mt-1 note">No history for {{ longDuration(unknown) }} of the 7 days.</div>
      <div v-if="facts.length" class="mt-1">
        <div v-for="f in facts" :key="f.label" data-test="state-fact"><span class="fact__label">{{ f.label }}:</span> {{ f.value }}</div>
      </div>
      <div v-if="base" class="mt-1">{{ base }}</div>
      <div v-if="saved" :class="{ 'mt-1': !base }">{{ saved }}</div>
      <div v-if="monthly">{{ monthly }}</div>
      <div v-if="saved || monthly" class="note">{{ estimates }}</div>
      <div v-if="idle" class="mt-1 note">{{ idleRead ? `${idle} ${idleRead}` : idle }}</div>
      <div v-if="note" class="mt-1 note">{{ note }}</div>
    </v-tooltip>
    <div v-if="legend && rows.length" class="legend" aria-hidden="true">
      <span v-for="item in legendItems" :key="item.key" :class="['legend__item', { 'legend__item--short': item.key === 'short' }]">
        <span class="legend__swatch"><span v-for="c in item.colors" :key="c" :class="`bg-${c}`" /></span>{{ item.label }}<span class="legend__share">{{ item.share }}</span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.dm-sb { flex: none; min-width: 0; }
.dm-sb--block { flex: 1 1 auto; width: 100%; }
.state-bar { padding: 6px 0; border-radius: 6px; outline: none; cursor: default; }
.state-bar:focus-visible { box-shadow: 0 0 0 2px rgb(var(--v-theme-secondary)); }
/* One seamless rounded bar, a soft light along its top: the short states are thin bands where awake turns into asleep,
   not separate beads; the short ones keep a few pixels, the long ones give them up. */
.track { position: relative; display: flex; border-radius: 999px; overflow: hidden; background: rgba(var(--v-theme-on-surface), 0.06); }
.track::after { content: ""; position: absolute; inset: 0; border-radius: inherit; pointer-events: none;
  background: linear-gradient(180deg, rgba(255, 255, 255, 0.24), rgba(255, 255, 255, 0) 60%); box-shadow: inset 0 0 0 1px rgba(var(--v-theme-on-surface), 0.05); }
.track--empty { background: repeating-linear-gradient(90deg, rgba(var(--v-theme-on-surface), 0.12) 0 6px, transparent 6px 10px); }
.track--empty::after { display: none; }
.segment { flex: 0 1 auto; min-width: 2px; height: 100%; transform-origin: left center;
  animation: dm-seg-in 0.8s var(--dm-ease) both; animation-delay: calc(var(--i) * 70ms); transition: filter 0.2s; }
.state-bar:hover .segment, .state-bar:focus-visible .segment { filter: brightness(1.12) saturate(1.1); }
@keyframes dm-seg-in { from { opacity: 0; transform: scaleX(0.2); } }
.legend { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 18px; margin-top: 8px; font-size: 0.8rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.legend__item { display: inline-flex; align-items: center; gap: 7px; white-space: nowrap; }
.legend__item--short { opacity: 0.8; }
.legend__swatch { display: inline-flex; width: 14px; height: 6px; border-radius: 3px; overflow: hidden; flex: none; }
.legend__swatch > span { flex: 1; }
.legend__share { margin-left: 1px; font-variant-numeric: tabular-nums; color: rgba(var(--v-theme-on-surface), var(--v-high-emphasis-opacity)); font-weight: 600; }
.rows td { padding: 1px 12px 1px 0; vertical-align: middle; }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
.note { opacity: 0.8; }
.fact__label { font-weight: 600; }
@media (prefers-reduced-motion: reduce) { .segment { animation: none; } }
</style>
