// Organization discovery in the dashboard: statuses, run targets, and criterion editing (dimension values as text).
import { BACKEND_KINDS as DISCOVERY_BACKEND_KINDS, CRITERION_BACKEND_KINDS, type BackendKind, type Criterion, type LintFinding, type ResourceKind, type RuleRef, type RunTarget, type Status } from '@dormeto/discovery/types';
import { cloudOf, type Cloud } from '@dormeto/fleet/clouds';
import { mdiCancel, mdiCheckCircleOutline, mdiEyeOffOutline, mdiFilterOffOutline, mdiHelpCircleOutline, mdiLogoutVariant, mdiMagnifyRemoveOutline, mdiPlusCircleOutline,
  mdiSleepOff } from '@mdi/js';
import { cloudWords } from './cloud-words';
import { exactTime, percent, relative } from './format';

export const STATUSES: Status[] = ['pending-onboarding', 'pending-offboarding', 'managed', 'ineligible', 'dismissed', 'excluded', 'out-of-scope', 'gone'];

// The status filters worth showing: those with candidates, and the one shown even when it has none (it stays selectable).
export const visibleStatuses = (counts: Partial<Record<Status, number>>, shown: Status | null): Status[] =>
  STATUSES.filter((s) => (counts[s] ?? 0) > 0 || s === shown);

// What each status means, the actions that leave it (operators; the perimeter: administrators) and what changes it by
// itself at the next discovery run; its icon (tables design §3: a cell shows the icon alone, its name in the tooltip), the
// icon of the action it waits for (To onboard, To offboard) or came from (Dismissed, Excluded) where there is one.
interface StatusMeta {
  label: string;
  color: string;
  icon: string;
  help: string;
  transitions: { action: string; to: string }[];
  changes?: string;
}
const META: Record<Status, StatusMeta> = {
  'pending-onboarding': {
    label: 'To onboard', color: 'primary', icon: mdiPlusCircleOutline, help: 'Eligible and in the perimeter, not onboarded yet: Dormeto can nap it once onboarded.',
    transitions: [{ action: 'Onboard', to: 'Managed' }, { action: 'Dismiss', to: 'Dismissed' }, { action: 'Exclude', to: 'Excluded' }],
    changes: 'Ineligible, Out of scope or Gone when its rules, its resource, the perimeter or its load balancer change.',
  },
  'pending-offboarding': {
    label: 'To offboard', color: 'warning', icon: mdiLogoutVariant, help: 'Onboarded, but out of the perimeter, excluded or no longer eligible (see the reason).',
    transitions: [{ action: 'Offboard', to: 'Out of scope, Excluded or Ineligible' }, { action: 'Include it again (Perimeter)', to: 'Managed' }],
    changes: 'Managed again when its rule or resource is eligible and in the perimeter.',
  },
  managed: {
    label: 'Managed', color: 'success', icon: mdiCheckCircleOutline, help: 'Onboarded: Dormeto naps it when idle.',
    transitions: [{ action: 'Offboard', to: 'To onboard' }, { action: 'Exclude', to: 'To offboard, kept awake until offboarded' }],
    changes: 'To offboard when it leaves the perimeter or is no longer eligible; Gone when its rule or resource is deleted.',
  },
  ineligible: {
    label: 'Ineligible', color: 'grey', icon: mdiSleepOff, help: 'In the perimeter, but Dormeto cannot nap it (see the reason).',
    transitions: [{ action: 'Dismiss', to: 'Dismissed' }, { action: 'Exclude', to: 'Excluded' }],
    changes: 'To onboard at the next discovery run once its reason is fixed.',
  },
  dismissed: {
    label: 'Dismissed', color: 'grey', icon: mdiEyeOffOutline, help: 'An operator chose not to onboard it, whatever later runs find.',
    transitions: [{ action: 'Restore', to: 'its status again' }],
  },
  excluded: {
    label: 'Excluded', color: 'error', icon: mdiCancel, help: 'Kept away by an exclusion, a global exclude or a filter exclude.',
    transitions: [{ action: 'Lift the exclusion (Exclusions)', to: 'its status again' }, { action: 'Remove the exclude (Perimeter)', to: 'its status again' }],
  },
  'out-of-scope': {
    label: 'Out of scope', color: 'grey', icon: mdiFilterOffOutline, help: 'No filter of the perimeter includes it.',
    transitions: [{ action: 'Include it (Perimeter)', to: 'To onboard or Ineligible' }],
  },
  gone: {
    label: 'Gone', color: 'grey', icon: mdiMagnifyRemoveOutline, help: 'Not found in the last scan of its account and region.',
    transitions: [],
    changes: 'Back to its status if a scan finds it again; a managed workload is offboarded from its workload view.',
  },
};

export const statusLabel = (s: Status): string => META[s]?.label ?? s;
export const statusColor = (s: Status): string => META[s]?.color ?? 'grey';
export const statusIcon = (s: Status): string => META[s]?.icon ?? mdiHelpCircleOutline;
export const statusHelp = (s: Status): string => META[s]?.help ?? '';
export const statusTransitions = (s: Status): { action: string; to: string }[] => META[s]?.transitions ?? [];
export const statusChanges = (s: Status): string | null => META[s]?.changes ?? null;

export function targetText(t: RunTarget): string {
  const where = `${t.account} · ${t.region === '*' ? 'all regions' : t.region}`;
  if (t.status === 'ok') return `${where}: ${t.rules ?? 0} rule${t.rules === 1 ? '' : 's'} in ${((t.ms ?? 0) / 1000).toFixed(1)} s`;
  return `${where}: ${t.status === 'error' ? t.error : t.reason}`;
}

// The last run's problems of the targets scanned, each said once (the review of the idle share's row): a text several
// account-regions say, as an organization-wide refusal does, is one line with their count and the first three named. Two texts
// are one when they differ only by what is each target's own: the count of an idle share text (discovery idle-share.ts and
// the standalone scans'), which is summed, and its account where the cloud's error names it (AWS's names the role's ARN).
// What one target alone says reads as it always did, a line a problem with its account and region.
// `1,204 accounts and regions (a · eu-west-1, a · eu-west-3, b · eu-west-1 and 1,201 more): …`; one account's:
// `a · 5 regions (eu-west-1, eu-west-3, us-east-1 and 2 more): …`.
const IDLE_UNREAD = /^the idle share of (\d+) (HTTP|standalone) candidates? could not be read: /;
const OWN = '\u0000';
const NAMED = 3;
export function runProblemLines(targets: RunTarget[]): { key: string; text: string }[] {
  const groups = new Map<string, { said: { where: string; text: string }[]; accounts: Set<string>; candidates: number; kind?: string; rest: string }>();
  for (const t of targets) {
    if (t.status === 'error') continue;
    const where = `${t.account} · ${t.region === '*' ? 'all regions' : t.region}`;
    for (const text of t.problems ?? []) {
      const idle = IDLE_UNREAD.exec(text);
      const rest = (idle ? text.slice(idle[0].length) : text).replaceAll(t.account, OWN);
      const key = `${idle?.[2] ?? ''}\n${rest}`;
      const group = groups.get(key) ?? groups.set(key, { said: [], accounts: new Set(), candidates: 0, ...(idle ? { kind: idle[2]! } : {}), rest }).get(key)!;
      group.said.push({ where, text });
      group.accounts.add(t.account);
      group.candidates += Number(idle?.[1] ?? 0);
    }
  }
  return [...groups].flatMap(([key, g]) => {
    const wheres = [...new Set(g.said.map((x) => x.where))];
    if (wheres.length === 1) return g.said.map((x, i) => ({ key: `${key}\n${i}`, text: `${x.where}: ${x.text}` }));
    // Named as the cloud names what an account is; one account's regions are named under it.
    const [account] = g.accounts;
    const owner = cloudWords(cloudOf(account!)).owner.toLowerCase();
    const alone = g.accounts.size === 1;
    const rest = g.rest.replaceAll(OWN, alone ? account! : `<${owner}>`);
    const names = alone ? wheres.map((x) => x.slice(account!.length + 3)) : wheres;
    const named = names.length > NAMED ? [...names.slice(0, NAMED), `${(names.length - NAMED).toLocaleString('en-US')} more`] : names;
    const count = wheres.length.toLocaleString('en-US');
    const text = g.kind ? `the idle share of ${g.candidates} ${g.kind} candidate${g.candidates === 1 ? '' : 's'} could not be read: ${rest}` : rest;
    return [{ key, text: `${alone ? `${account} · ${count} regions` : `${count} ${owner}s and regions`} (${named.slice(0, -1).join(', ')} and ${named.at(-1)}): ${text}` }];
  });
}

export const idleShare = (c: { idleHours7d: number | null }): string | null => (c.idleHours7d === null ? null : percent(c.idleHours7d, 168));

// A standalone candidate's idle share (vision standalone workloads design §4, §6): its default signal, the router's built-in
// (discovery standalone-idle.ts, gcp-standalone.ts): a server's CPU under 5 %, a database's connections under 1, at every
// 5-minute point, read from the cloud's metrics (cloud-words.ts).
const standaloneSource = (cloud: Cloud) => `${cloudWords(cloud).standalone.idleSource}, the default idle signals of its type (its CPU; ${cloudWords(cloud).standalone.database}'s connections), read by discovery: no onboarding needed. An hour with a missing point is not idle, and a resource stopped all week has no share.`;
const DATABASES: ResourceKind[] = ['rds-instance', 'rds-cluster', 'cloudsql-instance'];

// The idle share in words: hours of the last 7 days (168) without any request to the target group, or the backend service on
// Google Cloud; a standalone candidate's (`resource`: its kind), hours with its default signal under its threshold, and the
// share's source.
export function idleText(c: { idleHours7d: number; requests7d?: number | null; resource?: ResourceKind }, cloud: Cloud = 'aws'): { title: string; detail: string; source?: string } {
  if (c.resource) {
    const signal = DATABASES.includes(c.resource) ? 'no database connection' : 'its CPU under 5 %';
    return { title: `Idle ${cloudWords(cloud).idleAbout}${percent(c.idleHours7d, 168)} of the last 7 days`, detail: `${c.idleHours7d} of 168 hours with ${signal} at every 5-minute point.`, source: standaloneSource(cloud) };
  }
  const requests = !c.requests7d ? 'no request' : `${c.requests7d.toLocaleString('en-US')} request${c.requests7d === 1 ? '' : 's'}`;
  const words = cloudWords(cloud);
  return {
    // Google Cloud's share is an estimate (Google samples its metrics): the cell's ~, said in words.
    title: `Idle ${words.idleAbout}${percent(c.idleHours7d, 168)} of the last 7 days`,
    detail: `${c.idleHours7d} of 168 hours without any request to its ${words.target} (${requests} in 7 days).`,
  };
}

// The 7-day bar's idle line: a standalone workload's hours by its default signal, an HTTP one's by its requests.
export function idleLine(c: { idleHours7d: number; requests7d?: number | null; resource?: ResourceKind }, cloud: Cloud = 'aws'): string {
  return `${c.resource ? 'Idle' : 'Requests'}: ${idleText(c, cloud).detail}`;
}

// When an idle share was read, for its tooltip: the relative time with the exact one, as a 7-day bar's facts. A share a scan
// could not read (CloudWatch or Cloud Monitoring failed: the run says it on the region) is the one read before; `stale` says so.
export const idleReadText = (idleReadAt: string, now = Date.now(), { stale = false } = {}): string =>
  `Read ${relative(idleReadAt, now)} (${exactTime(idleReadAt)})${stale ? ': the last discovery run did not read it.' : '.'}`;
// A share the last run did not read: read before that run started (a kept share, a region whose scan failed, an account the
// run left out), once the run is over (a run still scanning has not reached every account). No time (an earlier API): not said.
export const idleStale = (idleReadAt: string | undefined, lastRun: { startedAt: string; status: string } | null): boolean =>
  Boolean(idleReadAt && lastRun && lastRun.status !== 'running' && idleReadAt < lastRun.startedAt);

// From red (always busy) through amber to green (always idle: the most to save).
export const idleColor = (idleHours7d: number): string => `hsl(${Math.round((120 * Math.min(Math.max(idleHours7d, 0), 168)) / 168)} 70% 42%)`;

// The first status people act on that has candidates: the Discovery view opens on it.
export function firstStatus(counts: Partial<Record<Status, number>>): Status {
  return STATUSES.find((s) => (counts[s] ?? 0) > 0) ?? 'pending-onboarding';
}

// The answer of the last request only: an earlier request answered later (a filter typed on, a page turned meanwhile) is
// dropped (null).
export function latestOnly() {
  let last = 0;
  return async <T>(request: () => Promise<T>): Promise<{ value: T } | null> => {
    const mine = ++last;
    const value = await request();
    return mine === last ? { value } : null;
  };
}

// Pages of a cursor-paged list: page n starts at the cursor page n - 1 gave; any page seen can be shown again.
export function cursorPages() {
  const cursors: (string | null)[] = [null];
  return {
    cursor: (page: number) => cursors[page] ?? null,
    loaded(page: number, next: string | null) {
      cursors.length = page + 1;
      if (next) cursors.push(next);
    },
    hasNext: (page: number) => cursors.length > page + 1,
    reset() {
      cursors.length = 1;
    },
  };
}

// A whole list read by its cursor (an export, a search), one page at a time, until its end ('list'), `limit` rows
// ('limit', the rows beyond dropped), a cursor given twice ('cursor'), or ceil(limit / page) + 25 requests ('requests'):
// a scoped user's pages can come back empty (the API filters them after its query), and a list must not be read forever.
// An aborted `signal` stops it before the next page ('stopped': a search replaced or cleared, its view left).
export interface CursorRead<T> { rows: T[]; requests: number; end: 'list' | 'limit' | 'cursor' | 'requests' | 'stopped' }
export async function readCursor<T>(ask: (cursor: string | null) => Promise<{ rows: T[]; cursor: string | null }>, limit: number, page: number, signal?: AbortSignal): Promise<CursorRead<T>> {
  const most = Math.ceil(limit / page) + 25;
  const rows: T[] = [];
  const seen = new Set<string>();
  for (let cursor: string | null = null, requests = 1; ; requests += 1) {
    if (signal?.aborted) return { rows, requests: requests - 1, end: 'stopped' };
    const answer = await ask(cursor);
    rows.push(...answer.rows);
    if (!answer.cursor) return { rows, requests, end: 'list' };
    if (rows.length >= limit) return { rows: rows.slice(0, limit), requests, end: 'limit' };
    if (seen.has(answer.cursor)) return { rows, requests, end: 'cursor' };
    if (requests >= most) return { rows, requests, end: 'requests' };
    seen.add(answer.cursor);
    cursor = answer.cursor;
  }
}

export type DimensionKey = Exclude<keyof Criterion, 'note'>;
// The discovery package's own list (Kubernetes workloads included): a criterion takes any kind it finds.
export const BACKEND_KINDS: BackendKind[] = [...DISCOVERY_BACKEND_KINDS];
// What a criterion's backend types take: those, and a standalone resource's databases (the discovery package's list).
const CRITERION_KINDS: string[] = [...CRITERION_BACKEND_KINDS];

export const DIMENSIONS: { key: DimensionKey; label: string; kind: 'list' | 'tags'; hint: string }[] = [
  { key: 'accountIds', label: 'Accounts or projects', kind: 'list', hint: '12-digit AWS account IDs, Google Cloud project IDs' },
  { key: 'ouIds', label: 'OUs or folders', kind: 'list', hint: 'AWS: ou-… or the root r-…; Google Cloud: folders/<n> or organizations/<n>; sub-OUs and subfolders included' },
  { key: 'accountTags', label: 'Account tags', kind: 'tags', hint: 'key=value, key= for any value' },
  { key: 'regions', label: 'Regions', kind: 'list', hint: 'eu-west-1 on AWS, europe-west2 or global on Google Cloud' },
  { key: 'loadBalancers', label: 'Load balancers', kind: 'list', hint: 'names with *, AWS ARNs, or Google Cloud paths (projects/…/urlMaps/… or …/backendServices/…)' },
  { key: 'hosts', label: 'Hosts', kind: 'list', hint: 'host names with *, for example *.example.com' },
  { key: 'resourceTags', label: 'Resource tags', kind: 'tags', hint: 'tags of the load balancer, rule or target group, of a standalone resource, or labels of the VMs behind a backend service: key=value' },
  { key: 'backendKinds', label: 'Backend types', kind: 'list', hint: 'instance, asg, ecs, k8s; for standalone resources also rds-instance, rds-cluster' },
];

export const dimensionOf = (key: DimensionKey) => DIMENSIONS.find((d) => d.key === key)!;

export function parseList(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean))];
}

export const formatList = (values: string[] | undefined): string => (values ?? []).join(', ');

export function parseTags(text: string): Record<string, string[]> {
  const tags: Record<string, string[]> = {};
  for (const part of text.split(/[,\n]+/).map((p) => p.trim()).filter(Boolean)) {
    const at = part.indexOf('=');
    const key = (at < 0 ? part : part.slice(0, at)).trim();
    const value = at < 0 ? '' : part.slice(at + 1).trim();
    if (!key) continue;
    tags[key] ??= [];
    if (value && !tags[key].includes(value)) tags[key].push(value);
  }
  return tags;
}

export const formatTags = (tags: Record<string, string[]> | undefined): string =>
  Object.entries(tags ?? {}).flatMap(([k, values]) => (values.length ? values.map((v) => `${k}=${v}`) : [`${k}=`])).join(', ');

export const formatDimension = (c: Criterion, key: DimensionKey): string =>
  (dimensionOf(key).kind === 'tags' ? formatTags(c[key] as Record<string, string[]> | undefined) : formatList(c[key] as string[] | undefined));

export function setDimension(c: Criterion, key: DimensionKey, text: string): Criterion {
  if (dimensionOf(key).kind === 'tags') return { ...c, [key]: parseTags(text) };
  const values = parseList(text);
  return { ...c, [key]: key === 'backendKinds' ? values.filter((v): v is BackendKind => CRITERION_KINDS.includes(v)) : values };
}

export function removeDimension(c: Criterion, key: DimensionKey): Criterion {
  const { [key]: _, ...rest } = c;
  return rest;
}

export const usedDimensions = (c: Criterion): DimensionKey[] => DIMENSIONS.map((d) => d.key).filter((k) => c[k] !== undefined);
export const availableDimensions = (c: Criterion): DimensionKey[] => DIMENSIONS.map((d) => d.key).filter((k) => c[k] === undefined);

// Lint findings about one include criterion of a filter.
export const lintFor = (findings: LintFinding[], filter: string, include: number) => findings.filter((f) => f.filter === filter && f.include === include);

// The rules of a candidate, one line each, by priority.
export const ruleLines = (rules: RuleRef[]): string[] => rules.map((r) => `priority ${r.priority} · ${r.listener} · ${r.conditions}`);
