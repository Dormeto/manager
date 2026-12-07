import { knowsLevels, resolvedOf } from './levels';
// The manager API's answers, computed from the demo model at each request (npm run dev:mock).
import type { Candidate } from '@dormeto/discovery/types';
import { cloudOf } from '@dormeto/fleet/clouds';
import { summaryOf } from '@dormeto/fleet/description';
import { addEnergy, savedEnergy } from '@dormeto/fleet/energy';
import type { AccessReport } from '../access';
import type {
  AlertsInfo, Backend, Costs, Counts, Discounts, Exclusion, FleetStates, IdleWindowAdvice, IpListsInfo, OffboardResult, Operation, Problem, RouterDetails, RouterInfo,
  GoogleConnectionAnswer, SavingsSummary, StoppedItem, WorkloadHistory, WorkloadStatus, WorkloadSummary,
} from '../types';
import { ROUTER_RULES } from './fixtures';
import { isStandaloneDemo, standaloneActivity, standaloneRow, standaloneStatus } from './standalone';
import { ACCOUNTS, ORG } from './org';
import { historyView, replayWindows, timeIn, type Burst } from './history';
import {
  activeExclusions, ecsCluster, fail, googleVerdict, hasHibernation, hibernationOf, lastRequest, managerReadAt, operationStatus, pausesOf, routerIn, type Demo, type DemoOperation, type DemoRouter, type DemoWorkload,
  knowsRecurrences, routerSettingsView,
} from './state';
import { DAY, HOUR, MINUTE, SECOND, day, hash, hex, iso, lastCheck, round } from './util';

const CHECK_SCHEDULE = 'cron(0/5 * * * ? *)';
const ALWAYS = { kind: 'always' } as const;

// --- Routers -----------------------------------------------------------------------------------------------------------

export function healthOf(d: Demo, r: DemoRouter): { status: 'ok' | 'warning' | 'error'; problems: (Problem & { code: string })[] } {
  const problems: (Problem & { code: string })[] = [];
  const { limit, needed } = r.concurrency;
  if (needed > 0.8 * limit) {
    problems.push({
      level: 'warning', code: 'concurrency',
      text: `Lambda concurrency limit of the account in this region is ${limit}: the router can need up to ${needed} at once (its waker's 24-hour peak, plus its queued naps and wakes, drift repairs and the check), more than 80% of it; requests beyond the limit get errors: request a higher quota`,
    });
  }
  const failed = d.workloads.filter((w) => w.router === r.name && w.state === 'FAILED').length;
  if (failed) problems.push({ level: 'warning', code: 'failed-workloads', text: `${failed} failed workload${failed === 1 ? '' : 's'}` });
  return { status: problems.length ? 'warning' : 'ok', problems };
}

const own = (d: Demo, r: DemoRouter) => d.workloads.filter((w) => w.router === r.name);
function byState(list: DemoWorkload[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const w of list) out[w.state] = (out[w.state] ?? 0) + 1;
  return out;
}
const pausedCount = (r: DemoRouter, list: DemoWorkload[]) => (r.pauses.length ? list.length : list.filter((w) => w.pauses.length).length);
const lastActivity = (list: DemoWorkload[]) => {
  const at = list.map((w) => w.updatedAt ?? 0).filter(Boolean);
  return at.length ? iso(Math.max(...at)) : null;
};

export function routerRow(d: Demo, r: DemoRouter, now: number): RouterInfo {
  const list = own(d, r);
  const running = d.operations.find((op) => ['install-router', 'upgrade-router', 'uninstall-router'].includes(op.type) && op.target.account === r.account
    && op.target.region === r.region && operationStatus(op, now) === 'running');
  const health = healthOf(d, r);
  return {
    name: r.name, cloud: r.cloud, region: r.region, account: r.account, source: r.source, ...(r.clusters.length ? { clusters: r.clusters } : {}),
    version: r.version, build: r.build, workloads: list.length, checkSchedule: CHECK_SCHEDULE, lastScheduledCheckAt: iso(lastCheck(now)),
    health: { status: health.status, problems: health.problems }, pauses: r.pauses, workloadStates: byState(list), paused: pausedCount(r, list),
    lastActivityAt: lastActivity(list), reporting: r.reporting, ...(r.description ? { summary: summaryOf(r.description.text) } : {}), checkedAt: iso(lastCheck(now) + 4 * SECOND),
    ...(running ? { operation: { id: running.id, type: running.type as 'install-router' | 'upgrade-router' | 'uninstall-router' } } : {}),
    ...(r.cloud === 'gcp' ? { upgrade: googleVerdict(r) } : {}),
  };
}

// The Google Cloud connection of the demo, as the API answers it ({ connection }, null when there is none): its host project
// (dormeto-dev), two service accounts, and the routers installed there.
export function googleConnection(d: Demo, now: number): GoogleConnectionAnswer {
  const routers = d.routers.filter((r) => r.cloud === 'gcp');
  if (!routers.length) return { connection: null };
  const project = routers[0]!.account;
  return {
    connection: {
      project, projectNumber: '1034397096264', pool: 'dmt-demo', provider: 'aws-121014831971', scopes: [`projects/${project}`],
      serviceAccounts: { discovery: `dmt-demo-discovery@${project}.iam.gserviceaccount.com`, command: `dmt-demo-command@${project}.iam.gserviceaccount.com` },
      routers: routers.map((r) => ({ project: r.account, region: r.region, controller: `https://dmtr-${r.region}-controller-demo-nw.a.run.app`, version: r.version })),
      googleAdded: [], connectedAt: iso(now - 9 * DAY), connectedBy: ORG.me, cli: '0.14.0',
    },
  };
}

// When each list was last downloaded: its refresh period, a few minutes past.
const fetchedAt = (refreshHours: number, now: number) => iso(Math.floor((now - 12 * MINUTE) / (refreshHours * HOUR)) * refreshHours * HOUR + 12 * MINUTE);

export function routerDetails(d: Demo, r: DemoRouter, now: number): RouterDetails {
  const list = own(d, r);
  const health = healthOf(d, r);
  const source = r.source;
  return {
    name: r.name, cloud: r.cloud, region: r.region, account: r.account, ...(r.clusters.length ? { clusters: r.clusters } : {}),
    ...(r.cloud === 'gcp' ? { upgrade: googleVerdict(r) } : {}),
    router: { name: r.name, version: r.version, build: r.build },
    configuration: {
      checkSchedule: { value: CHECK_SCHEDULE, source },
      ipLists: { value: r.ownLists.map(({ entries: _e, ...l }) => l), source },
      // The manager's IP lists don't reach a Google Cloud router (Google Cloud manager design §6.5).
      ...(r.readsManager && r.cloud !== 'gcp' ? { ipListsCatalog: { value: { url: ORG.catalogUrl, lists: ORG.ipLists.map(({ name, action, refreshHours }) => ({ name, action, refreshHours })) }, source } } : {}),
      noWakeRules: { value: ROUTER_RULES, source },
      metrics: { value: r.metrics, source },
    },
    pauses: r.pauses,
    description: r.description,
    ...(hasHibernation(r) ? {
      settings: routerSettingsView(r),
      managerSettings: {
        // A Google Cloud router reads no URL: the manager pushes the organization's level to it (readAt: when).
        ...(r.readsManager
          ? { url: r.cloud === 'gcp' ? null : ORG.catalogUrl.replace(/[^/]*$/, 'settings.json'), hibernate: d.hibernation.hibernate, readAt: iso(managerReadAt(now)), error: null }
          : { url: null, hibernate: null, readAt: null, error: null }),
        // A router before joined windows answers none.
        ...(knowsRecurrences(r.version) ? { joinMinutes: r.readsManager ? d.hibernation.joinMinutes : null } : {}),
        // Settings at scale (router 0.37.0): the organization's defaults and types it holds.
        ...(knowsLevels(r.version) && r.readsManager && d.hibernation.defaults ? { defaults: d.hibernation.defaults } : {}),
        ...(knowsLevels(r.version) && r.readsManager && d.hibernation.types ? { types: d.hibernation.types } : {}),
      },
    } : {}),
    workloads: { total: list.length, byState: byState(list), paused: pausedCount(r, list), lastActivityAt: lastActivity(list) },
    health: {
      status: health.status, problems: health.problems, checkSchedule: CHECK_SCHEDULE, lastScheduledCheckAt: iso(lastCheck(now)),
      lambda: { controller: { errors: 0, throttles: 0 }, waker: { errors: 0, throttles: 0, peakConcurrency: r.peak } },
      queues: { check: 0, controller: 0 },
      ipLists: [
        ...r.ownLists.map((l) => ({ name: l.name, entries: l.entries, fetchedAt: fetchedAt(l.refreshHours, now), source: 'terraform' as const })),
        ...(r.readsManager && r.cloud !== 'gcp' ? ORG.ipLists : []).map((l) => ({ name: l.name, entries: l.entries, fetchedAt: fetchedAt(l.refreshHours, now), source: 'manager' as const })),
      ],
      concurrency: r.concurrency,
    },
  };
}

// The alerts' e-mail subscribers: the administrator and the first operator, shown masked as SNS does.
const ALERTED = [...new Set([ORG.me, ORG.actors[0]])];
const masked = (email: string) => `${email.slice(0, 2)}***${email.slice(email.indexOf('@'))}`;

export function alerts(d: Demo): AlertsInfo {
  const since = iso(d.t0 - 3 * DAY - 4 * HOUR);
  return {
    alarms: d.routers.flatMap((r) => healthOf(d, r).problems.filter((p) => p.code === 'concurrency').map((p) => ({
      id: `router#${r.account}#${r.region}`, kind: 'router' as const, name: r.name, account: r.account, region: r.region, level: 'warning' as const, since,
      problems: [{ ...p, since, hint: `Request a higher quota of Lambda concurrent executions in ${r.region} (Service Quotas): the router can need up to ${r.concurrency.worstCase} if every workload not awake woke at once.` }],
    }))),
    notifications: {
      topicArn: `arn:aws:sns:${ORG.scenario.regions[0]}:${ACCOUNTS[0]!.id}:dmt-demo-manager-alerts`, confirmed: ALERTED.length, pending: 1,
      endpoints: [
        ...ALERTED.map((email) => ({ protocol: 'email', endpoint: masked(email), pending: false })),
        { protocol: 'email', endpoint: masked(`platform@${ORG.scenario.domain}`), pending: true },
      ],
    },
  };
}

export function ipLists(now: number): IpListsInfo {
  return {
    catalog: ORG.catalogUrl,
    lists: ORG.ipLists.map((l) => {
      const at = fetchedAt(l.refreshHours, now);
      return { name: l.name, url: l.url, action: l.action, refreshHours: l.refreshHours, version: at.replace(/[-:]/g, '').slice(0, 13), entries: l.entries, dropped: 0, fetchedAt: at, lastAttemptAt: iso(Math.floor((now - 12 * MINUTE) / HOUR) * HOUR + 12 * MINUTE) };
    }),
  };
}

// --- Workloads ---------------------------------------------------------------------------------------------------------

const discountsOf = (d: Demo): Discounts | null => (d.savings.compute || d.savings.databases ? { compute: d.savings.compute, databases: d.savings.databases } : null);
const discounted = (item: StoppedItem, hourly: number, discounts: Discounts | null) =>
  (discounts ? hourly * (1 - (item.kind === 'rds' || item.kind === 'aurora-serverless' || item.kind === 'cloudsql' ? discounts.databases : discounts.compute) / 100) : hourly);

// Its savings over the last 30 days: what its naps saved, its share of time asleep, what its last nap stopped.
export function costsOf(d: Demo, w: DemoWorkload, now: number): Costs {
  const view = historyView(w.entries, now - 30 * DAY, now);
  const known = view.phases.filter((p) => p.state !== 'UNKNOWN').reduce((n, p) => n + Date.parse(p.to) - Date.parse(p.from), 0);
  const asleep = timeIn(view, 'ASLEEP') / HOUR;
  const discounts = discountsOf(d);
  const items = w.itemsKnown ? w.items.map(({ item, hourly }) => ({ item, hourly: round(discounted(item, hourly, discounts), 4) })) : [];
  const hourly = items.reduce((n, i) => n + i.hourly, 0);
  const napAt = [...view.phases].reverse().find((p) => p.state === 'ASLEEP')?.from ?? null;
  return {
    baseline: ALWAYS, from: iso(now - 30 * DAY), to: iso(now), napAt: items.length ? napAt : null, savedShare: known ? asleep / (known / HOUR) : null, items,
    saved: { usd: round(asleep * hourly), hours: round(asleep, 1), unpricedHours: items.length ? 0 : round(asleep, 1) }, ...(discounts ? { discounts } : {}),
  };
}

const states7d = (w: DemoWorkload, now: number) => ({ from: iso(now - 7 * DAY), to: iso(now), totals: historyView(w.entries, now - 7 * DAY, now).totals });
// The energy its naps did not use, as the API estimates it with its costs (its own energy.ts): its last nap's items over its
// hours asleep, in its region.
const energyOf = (w: DemoWorkload, c: Costs) => savedEnergy(c.items.map((i) => i.item), c.saved.hours, w.region);

// Requests while not awake (the router's daily counters): scanners ignored, requests deferred, wakes by trigger.
const IGNORED = ['scanner path', 'bot user agent', 'list ipsum', 'HEAD', 'rule health-checks', 'list tor-exits'];
function countsOf(w: DemoWorkload, from: number, to: number): Counts {
  const counts: Counts = { ignored: {}, deferred: {}, wakes: {} };
  const add = (into: Record<string, number>, key: string, n = 1) => { into[key] = (into[key] ?? 0) + n; };
  for (const b of w.bursts) {
    if (!b.noise || b.start < from || b.start >= to) continue;
    const h = hash(`${w.name}:${b.start}`);
    if (h % 7 === 0) add(counts.deferred, 'list cloud-scanners', b.requests);
    else if (w.wakeMode === 'browser' && h % 3 === 0) add(counts.deferred, 'browser mode', b.requests);
    else add(counts.ignored, IGNORED[h % IGNORED.length]!, b.requests);
  }
  for (const e of w.entries) {
    const at = Date.parse(e.at);
    if (e.to !== 'WAKING' || at < from || at >= to) continue;
    add(counts.wakes, !e.cause || e.cause === 'pending-wake' ? 'normal' : e.cause);
  }
  return counts;
}
const sum = (r: Record<string, number>) => Object.values(r).reduce((n, v) => n + v, 0);

function kinds(w: DemoWorkload): string[] {
  const database = w.google ? 'cloudsql-instance' : 'rds-instance';
  const all = w.backends.map((b) => (b.kind === 'rds' ? database : b.kind));
  return [...new Set([...all.filter((k) => k !== database), ...all.filter((k) => k === database)])];
}

export function workloadRow(d: Demo, w: DemoWorkload, now: number, options: { idle?: boolean; states?: boolean } = {}): WorkloadSummary & { region: string; targetGroupArn?: string } {
  const row = httpRow(d, w, now, options);
  return isStandaloneDemo(w) ? standaloneRow(w, row) as WorkloadSummary & { region: string } : row;
}
function httpRow(d: Demo, w: DemoWorkload, now: number, { idle = false, states = false } = {}): WorkloadSummary & { region: string; targetGroupArn?: string } {
  const total = countsOf(w, now - 7 * DAY, now);
  const costs = states ? costsOf(d, w, now) : null;
  return {
    router: w.router, workloadId: w.workloadId, cloud: w.cloud, account: w.account, region: w.region, name: w.name === w.workloadId ? undefined : w.name, tags: { ...w.tags }, can: { wake: true, nap: true }, ...(w.schedule ? { scheduled: true } : {}), ...(w.state === 'ASLEEP' && hibernationOf(d, w, now)?.instances?.some((i) => i.hibernated) ? { hibernated: true as const } : {}), state: w.state, url: `https://${w.hosts[0]}/`, wakeMode: w.wakeMode, ...(w.description ? { summary: summaryOf(w.description.text) } : {}),
    wakeCount: w.wakeCount, awakeSince: w.awakeSince === null ? null : iso(w.awakeSince), wakeStartedAt: w.wakeStartedAt === null ? null : iso(w.wakeStartedAt),
    failedAt: w.failedAt === null ? null : iso(w.failedAt), failure: w.failure, consecutiveFailures: w.consecutiveFailures,
    nextAttemptAt: w.nextAttemptAt === null ? null : iso(w.nextAttemptAt), fallbacks: [], updatedAt: w.updatedAt === null ? null : iso(w.updatedAt),
    pendingWake: w.pendingWake, backends: kinds(w), pauses: pausesOf(d, w), settings: w.settings, ...(w.google ? {} : { targetGroupArn: w.targetGroupArn }),
    stats7d: { ignored: sum(total.ignored), deferred: sum(total.deferred), wakes: sum(total.wakes) },
    ...(idle && w.idleHours7d !== null ? { idleHours7d: w.idleHours7d, requests7d: w.requests7d, ...idleReadAt(d, w) } : {}),
    ...(costs ? { states7d: states7d(w, now), costs, energy: energyOf(w, costs) } : {}),
  };
}

const backendStatus = (state: string) => (state === 'AWAKE' ? 'running' : state === 'ASLEEP' || state === 'FAILED' ? 'stopped' : 'transitioning');
const targetState = (state: string) => (state === 'AWAKE' ? 'healthy' : state === 'WAKING' ? 'initial' : state === 'NAPPING' ? 'draining' : 'unused');
const ip = (w: DemoWorkload, i: number) => {
  const h = hex(`ip:${w.name}:${i}`, 6);
  return `10.${parseInt(h.slice(0, 2), 16) % 32}.${parseInt(h.slice(2, 4), 16)}.${(parseInt(h.slice(4, 6), 16) % 250) + 4}`;
};
const WARM_POOL = 'add a warm pool in Stopped state with reuse on scale-in: a nap keeps the instances stopped in the pool and a wake restarts them instead of '
  + 'launching new ones (the application must start at boot: user data runs at the first boot only)';

// What a forced offboarding leaves down of a workload, as the operation says it (the engine's `offboarded`): the result's
// backends and sentences, and the words of its offboard step's detail. AWS names what to put back of each backend its nap
// stopped (the router's lambda/src/lib/forced-offboard.mjs); Google Cloud names the backends that are not up. A Kubernetes owner
// gets its replicas back, so it is not left.
export function leftDown(w: DemoWorkload): { result: OffboardResult; detail: string } {
  const { backends } = backendsOf(w);
  if (w.google) {
    const NAMES: Record<string, string> = { instance: 'VM', asg: 'managed instance group', 'cloudsql-instance': 'Cloud SQL instance' };
    const left = backends.filter((b) => b.kind in NAMES).map((b) => {
      const [, scope, location] = /\/(zones|regions)\/([^/]+)\//.exec(b.id) ?? [];
      return { kind: b.kind, id: b.id.split('/').at(-1)!, ...(scope ? { location: location! } : {}) };
    });
    return { result: { left }, detail: left.length ? `left down: ${left.map((b) => `${NAMES[b.kind]} ${'location' in b ? `${b.location}/` : ''}${b.id}`).join(', ')}` : '' };
  }
  const left: NonNullable<OffboardResult['left']> = [];
  const notGivenBack: string[] = [];
  for (const b of w.backends) {
    const own = backends.find((x) => x.kind === (b.kind === 'rds' ? 'rds-instance' : b.kind))!;
    if (b.kind === 'instance') {
      left.push({ kind: 'instance', id: own.id });
      notGivenBack.push(`instance ${own.id} is stopped: start it`);
    } else if (b.kind === 'asg') {
      left.push({ kind: 'asg', id: own.id, min: b.count, desired: b.count });
      notGivenBack.push(`Auto Scaling group ${own.id} is at 0 instances, its processes AlarmNotification, ScheduledActions and AZRebalance suspended: set its minimum size back to ${b.count} and its desired capacity to ${b.count}, and resume these processes`);
    } else if (b.kind === 'ecs') {
      left.push({ kind: 'ecs', id: own.id, desired: b.count });
      notGivenBack.push(`ECS service ${own.id.split(':service/').at(-1)} is at 0 tasks: set its desired count back to ${b.count}`);
    } else if (b.kind === 'rds') {
      left.push({ kind: 'rds-instance', id: b.id });
      notGivenBack.push(`RDS instance ${b.id} is stopped: start it`);
    }
  }
  return { result: { left, ...(notGivenBack.length ? { notGivenBack } : {}) }, detail: notGivenBack.length ? `left down: ${notGivenBack.join('; ')}` : '' };
}

function backendsOf(w: DemoWorkload): { backends: Backend[]; targets: { id: string; state: string }[]; recommendations: { backend: string; message: string }[] } {
  const status = backendStatus(w.state);
  const running = w.state === 'AWAKE' || w.state === 'WAKING' || w.state === 'NAPPING';
  const backends: Backend[] = [];
  const targets: { id: string; state: string }[] = [];
  const recommendations: { backend: string; message: string }[] = [];
  for (const b of w.backends) {
    // Google Cloud: resource paths, and no target of a target group.
    if (w.google && b.kind === 'instance') {
      backends.push({ kind: 'instance', id: `projects/${w.account}/zones/${w.region}-a/instances/${w.workloadId}`, status });
    } else if (w.google && b.kind === 'asg') {
      backends.push({ kind: 'asg', id: `projects/${w.account}/regions/${w.region}/instanceGroupManagers/${w.workloadId}`, status, min: running ? b.count : 0, desired: running ? b.count : 0, max: b.count, warmPool: null });
    } else if (w.google && b.kind === 'rds') {
      backends.push({ kind: 'cloudsql-instance', id: `projects/${w.account}/instances/${b.id}`, status });
    } else if (b.kind === 'instance') {
      backends.push({ kind: 'instance', id: w.instanceId, status });
      targets.push({ id: w.instanceId, state: targetState(w.state) });
    } else if (b.kind === 'asg') {
      const id = `${w.name}-asg`;
      const up = w.state === 'AWAKE' || w.state === 'NAPPING';
      backends.push({ kind: 'asg', id, status, min: up ? b.count : 0, desired: up || w.state === 'WAKING' ? b.count : 0, max: b.count, warmPool: b.warmPool ? { state: 'Stopped', size: b.count, reuseOnScaleIn: true } : null });
      if (running) for (let i = 0; i < b.count; i += 1) targets.push({ id: `i-0${hex(`asg:${w.name}:${i}`, 16)}`, state: targetState(w.state) });
      if (!b.warmPool && !w.google) recommendations.push({ backend: id, message: WARM_POOL });
    } else if (b.kind === 'ecs') {
      backends.push({ kind: 'ecs', id: `arn:aws:ecs:${w.region}:${w.account}:service/${ecsCluster(w.account, w.region)}/${w.name}`, status });
      if (running) for (let i = 0; i < b.count; i += 1) targets.push({ id: ip(w, i), state: targetState(w.state) });
    } else if (b.kind === 'k8s') {
      backends.push({ kind: 'k8s', id: `${b.cluster}/${b.namespace}/Deployment/${b.owner}`, status, cluster: b.cluster, replicas: b.count, keda: false, switch: 'ingress' });
      if (running) for (let i = 0; i < b.count; i += 1) targets.push({ id: ip(w, i), state: targetState(w.state) });
    } else {
      backends.push({ kind: 'rds-instance', id: b.id, status, companion: true });
    }
  }
  return { backends, targets, recommendations };
}

export function workloadStatus(d: Demo, w: DemoWorkload, now: number): WorkloadStatus {
  const status = httpStatus(d, w, now);
  return isStandaloneDemo(w) ? standaloneStatus(w, status, now) : status;
}
function httpStatus(d: Demo, w: DemoWorkload, now: number): WorkloadStatus {
  const router = d.routers.find((r) => r.name === w.router)!;
  const row = workloadRow(d, w, now, { idle: true, states: true });
  const { backends, targets, recommendations } = backendsOf(w);
  const pauses = pausesOf(d, w);
  const lastRequestAt = lastRequest(w, now);
  const eligibleAt = lastRequestAt === null ? null : lastRequestAt + w.settings.idleMinutes * MINUTE;
  const route = w.state === 'AWAKE' ? 'app' : 'waker';
  const today = Math.floor(now / DAY) * DAY;
  return {
    workloadId: w.workloadId, name: w.name, description: w.description, tags: { ...w.tags }, can: { wake: true, nap: true }, ...(hibernationOf(d, w, now) ? { hibernation: hibernationOf(d, w, now)! } : {}), ...(row.hibernated ? { hibernated: true as const } : {}), url: row.url, router: { version: router.version, build: router.build }, state: w.state, updatedAt: row.updatedAt,
    awakeSince: row.awakeSince, wakeStartedAt: row.wakeStartedAt, failedAt: row.failedAt, failure: w.failure, consecutiveFailures: w.consecutiveFailures,
    nextAttemptAt: row.nextAttemptAt ?? null, fallbacks: [], ...(w.fallbackTypes.length ? { fallbackInstanceTypes: [...w.fallbackTypes] } : {}), wakeCount: w.wakeCount, holders: w.state === 'WAKING' ? 1 : 0, pendingWake: w.pendingWake, pauses,
    ...(w.google ? w.google : { targetGroupArn: w.targetGroupArn }), source: w.source, cloud: w.cloud, account: w.account, region: w.region, states7d: row.states7d, costs: row.costs, energy: row.energy,
    ...(w.idleHours7d !== null ? { idleHours7d: w.idleHours7d, requests7d: w.requests7d, ...idleReadAt(d, w) } : {}), drift: w.drift,
    lastRequestAt: lastRequestAt === null ? null : iso(lastRequestAt),
    nap: w.state === 'AWAKE' && !pauses.length && eligibleAt !== null
      ? { eligibleAt: iso(eligibleAt), latestAt: iso(eligibleAt + 5 * MINUTE), inSeconds: Math.max(0, Math.round((eligibleAt - now) / SECOND)) } : null,
    route, rules: w.ruleArns.map((arn, i) => ({ arn, priority: String(w.priority + i), conditions: `host ${w.hosts[i] ?? w.hosts[0]}`, route })), issues: [],
    backends, ignoredTargets: [], recommendations, targets, settings: w.settings,
    stats: { days: 7, since: day(today - 6 * DAY), today: countsOf(w, today, now), total: countsOf(w, now - 7 * DAY, now) },
    ipLists: [
      ...router.ownLists.map((l) => ({ name: l.name, action: l.action, url: l.url, entries: l.entries, fetchedAt: fetchedAt(l.refreshHours, now) })),
      ...ORG.ipLists.map((l) => ({ name: l.name, action: l.action, url: l.url, entries: l.entries, fetchedAt: fetchedAt(l.refreshHours, now) })),
    ],
    wakeMode: w.wakeMode, wakeRules: w.wakeRules, noWakeRules: [...ROUTER_RULES, ...w.noWakeRules],
    // Settings at scale (router 0.37.0): each setting resolved, where it comes from, the type and the rules of every level.
    ...(knowsLevels(router.version) ? resolvedOf(d, w) : {}),
  };
}

export function workloadHistory(d: Demo, w: DemoWorkload, days: number, now: number): WorkloadHistory {
  const view = historyView(w.entries, now - days * DAY, now);
  const asleep = timeIn(view, 'ASLEEP') / HOUR;
  const discounts = discountsOf(d);
  const items = w.itemsKnown ? w.items.map(({ item, hourly }) => {
    const price = round(discounted(item, hourly, discounts), 4);
    return { item, hourly: price, hours: round(asleep, 1), usd: round(asleep * price) };
  }) : [];
  return {
    ...view, truncated: false,
    savings: {
      usd: round(items.reduce((n, i) => n + i.usd, 0)), hours: round(asleep, 1), items,
      unpriced: items.length || !asleep ? [] : [{ reason: 'no nap described yet (router 0.27.0)', hours: round(asleep, 1) }], baseline: ALWAYS, ...(discounts ? { discounts } : {}),
    },
  };
}

// The idle window advice (R10), computed once a day: its last 14 days of requests replayed.
export function idleAdvice(d: Demo, w: DemoWorkload, now: number): IdleWindowAdvice {
  const computedAt = Math.floor(now / DAY) * DAY + 2 * HOUR + 17 * MINUTE > now ? Math.floor(now / DAY) * DAY - DAY + 2 * HOUR + 17 * MINUTE : Math.floor(now / DAY) * DAY + 2 * HOUR + 17 * MINUTE;
  const to = Math.floor(computedAt / HOUR) * HOUR;
  const from = to - 14 * DAY;
  const list = w.bursts.filter((b) => b.start >= from && b.end <= to);
  const costs = costsOf(d, w, now);
  const hourly = costs.items.length ? costs.items.reduce((n, i) => n + (i.hourly ?? 0), 0) : null;
  const median = historyView(w.entries, now - 30 * DAY, now).wakes.medianMs;
  const wakeMs = median ?? w.wakeMs;
  const { rows, recommended, replayedWakes } = replayWindows(list, w.settings.idleMinutes, from, to, wakeMs, w.napMs, hourly);
  const actual = historyView(w.entries, from, to).wakes.count;
  return {
    computedAt: iso(computedAt), from: iso(from), to: iso(to), current: w.settings.idleMinutes, recommended, checkMinutes: 5,
    wakeSeconds: median === null ? null : Math.round(median / SECOND), priced: hourly !== null, windows: rows,
    actual: { wakes: actual, replayedWakes, noisy: replayedWakes > actual * 1.2 + 2 }, wakerTargetGroup: true, hours: requestHours(list, from, to), ...(w.google ? { estimated: true as const } : {}),
  };
}

// The requests of the bursts per hour from `from` (each burst's spread over the hours it spans), as the API adds up
// CloudWatch's minutes.
function requestHours(list: Burst[], from: number, to: number): { from: string; counts: number[] } {
  const counts: number[] = new Array(Math.ceil((to - from) / HOUR)).fill(0);
  for (const b of list) {
    const end = Math.max(b.end, b.start + 1);
    for (let t = b.start; t < end; t = (Math.floor(t / HOUR) + 1) * HOUR) {
      const i = Math.floor((t - from) / HOUR);
      const share = (Math.min(end, (Math.floor(t / HOUR) + 1) * HOUR) - t) / (end - b.start);
      if (i >= 0 && i < counts.length) counts[i] = (counts[i] ?? 0) + b.requests * share;
    }
  }
  return { from: iso(from), counts: counts.map((n) => Math.round(n)) };
}

// All the workloads' bar (GET /workloads/states), from each one's figures.
export function fleetStates(d: Demo, now: number): FleetStates {
  const totals: Record<string, number> = {};
  const saved = { usd: 0, hours: 0, unpricedHours: 0 };
  let hourly = 0;
  let monthly = 0;
  let priced = 0;
  let energy = { kwh: 0, co2Kg: 0, estimated: 0 };
  let estimated = 0;
  for (const w of d.workloads) {
    for (const [state, seconds] of Object.entries(states7d(w, now).totals)) totals[state] = (totals[state] ?? 0) + seconds;
    const c = costsOf(d, w, now);
    const e = energyOf(w, c);
    if (e.estimated) { energy = addEnergy(energy, e); estimated += 1; }
    saved.usd += c.saved.usd;
    saved.hours += c.saved.hours;
    saved.unpricedHours += c.saved.unpricedHours;
    if (!c.items.length) continue;
    const h = c.items.reduce((n, i) => n + (i.hourly ?? 0), 0);
    hourly += h;
    monthly += h * 730 * (c.savedShare ?? 0);
    priced += 1;
  }
  const discounts = discountsOf(d);
  return {
    workloads: d.workloads.length, computedAt: iso(now - 7 * MINUTE), cacheMinutes: 60, states7d: { from: iso(now - 7 * DAY), to: iso(now), totals },
    costs: { baseline: ALWAYS, saved: { usd: round(saved.usd), hours: round(saved.hours, 1), unpricedHours: round(saved.unpricedHours, 1) }, hourly: priced ? round(hourly, 4) : null, monthly: priced ? round(monthly) : null, priced, ...(discounts ? { discounts } : {}) },
    energy: { ...energy, workloads: estimated },
  };
}

// The daily job's summary (R9), computed once from the histories: the 30 days to yesterday, priced without discount.
const summaries = new WeakMap<Demo, SavingsSummary>();
export function savingsSummary(d: Demo): SavingsSummary {
  const kept = summaries.get(d);
  if (kept) return kept;
  const today = Math.floor(d.t0 / DAY) * DAY;
  const from = today - 30 * DAY;
  const daily = new Array<number>(30).fill(0);
  let asleepHours = 0;
  const perWorkload = d.workloads.map((w) => {
    const hourly = w.items.reduce((n, i) => n + i.hourly, 0);
    let usd = 0;
    for (const p of historyView(w.entries, from, today).phases) {
      if (p.state !== 'ASLEEP') continue;
      for (let t = Date.parse(p.from); t < Date.parse(p.to);) {
        const i = Math.floor((t - from) / DAY);
        const end = Math.min(Date.parse(p.to), from + (i + 1) * DAY);
        const hours = (end - t) / HOUR;
        daily[i] = (daily[i] ?? 0) + hours * hourly;
        usd += hours * hourly;
        asleepHours += hours;
        t = end;
      }
    }
    return { w, usd };
  });
  const days = daily.map((usd, i) => ({ date: day(from + i * DAY), usd: round(usd) }));
  const total = days.reduce((n, x) => n + x.usd, 0);
  const month = day(today - DAY).slice(0, 7);
  const summary: SavingsSummary = {
    computedAt: iso(today + 31 * MINUTE > d.t0 ? today - DAY + 31 * MINUTE : today + 31 * MINUTE), day: day(today - DAY), baseline: ALWAYS,
    last30: { usd: round(total), asleepHours: round(asleepHours, 1), days },
    month: { month, usd: round(days.filter((x) => x.date.startsWith(month)).reduce((n, x) => n + x.usd, 0)) },
    cumulative: { usd: round(total + (total / 30) * 66 * 0.84), since: day(today - 96 * DAY), lastDay: day(today - DAY) },
    top: perWorkload.sort((a, b) => b.usd - a.usd).slice(0, 5).map(({ w, usd }) => ({ account: w.account, region: w.region, router: w.router, workloadId: w.workloadId, name: w.name, usd: round(usd) })),
    unpriced: { workloads: 0, hours: 0 }, workloads: d.workloads.length, dormeto: { usdMonth: 5.87 },
  };
  summaries.set(d, summary);
  return summary;
}

// --- Discovery and operations --------------------------------------------------------------------------------------------

export function accessReport(d: Demo, limit: number): AccessReport {
  const missing = ACCOUNTS.filter((a) => !a.command);
  const run = d.runs.at(-1)!.record;
  // A Google Cloud project the connection's command account cannot act in yet: its reason is the check's, with the connect command.
  const projects = d.routers.some((r) => r.cloud === 'gcp') ? [{
    account: 'shop-prod', name: 'shop-prod', discovery: { ok: true as const },
    command: { ok: false as const, reason: `the command account dmt-dev-command@dormeto-dev.iam.gserviceaccount.com is missing compute.instances.createTagBinding, compute.instances.deleteTagBinding on the project shop-prod: dormeto gcp connect --project dormeto-dev --profile <profile> --env dev` },
  }] : [];
  return {
    counts: { ready: ACCOUNTS.length - missing.length, discoveryMissing: 0, commandMissing: missing.length + projects.length, unchecked: 0 },
    accounts: [
      ...missing.map((a) => ({
        account: a.id, name: a.name, discovery: { ok: true as const }, command: { ok: false as const, reason: 'AccessDenied: the role DmtCommandRole does not exist or does not trust the manager' }, forwarder: 'impossible' as const,
      })),
      ...projects,
    ].slice(0, limit),
    cursor: null, delegation: 'ok', checkedAt: run.status === 'running' ? d.runs.at(-2)?.record.finishedAt ?? run.startedAt : run.finishedAt,
    ...(d.config.config.eventRefresh?.enabled ? {
      forwarders: { connected: 4, connecting: 0, impossible: missing.map((a) => ({ account: a.id, name: a.name, reason: 'no command role: the forwarder is installed through it' })) },
    } : {}),
  };
}

// When an idle share was read, as the API says it (`idleReadAt`): the time a kept share's candidate holds (state.ts
// keepIdleShares), else, in the demo, the last run that finished. of: a workload, whose share is its candidate's.
const idleReadAt = (d: Demo, of?: { account: string; workloadId: string }) => {
  const kept = of ? d.candidates.find((c) => c.workloadId === of.workloadId && c.account === of.account)?.idleReadAt : undefined;
  const run = d.runs.findLast((r) => r.record.status !== 'running');
  return kept ? { idleReadAt: kept } : run ? { idleReadAt: run.record.finishedAt } : {};
};

export function candidateView(d: Demo, c: Candidate, now: number) {
  // A Google Cloud candidate of a `global` load balancer is on its project's router of any region.
  const google = cloudOf(c.account) === 'gcp';
  const w = c.workloadId ? d.workloads.find((x) => x.workloadId === c.workloadId && x.account === c.account && (google || x.region === c.region)) : undefined;
  const router = google ? d.routers.find((r) => r.name === w?.router) : routerIn(d, c.account, c.region);
  const running = (o: DemoOperation) => operationStatus(o, now) === 'running';
  const op = google
    ? d.operations.find((o) => running(o) && (o.type === 'onboard' ? o.target.backendService === c.id : o.type === 'offboard' && Boolean(c.workloadId) && o.target.workloadId === c.workloadId && o.target.account === c.account))
    : d.operations.find((o) => running(o) && o.target.account === c.account && o.target.region === c.region
      && (o.type === 'onboard' ? o.target.targetGroupArn === c.targetGroupArn : o.type === 'offboard' && Boolean(c.workloadId) && o.target.workloadId === c.workloadId));
  return {
    ...c, ...(typeof c.idleHours7d === 'number' && !c.goneAt && !c.idleReadAt ? idleReadAt(d) : {}), ...(cloudOf(c.account) === 'gcp' ? { cloud: 'gcp' as const } : {}), ...(c.workloadId && (w || router) ? { workload: { router: router?.name ?? w!.router, workloadId: c.workloadId, name: w?.name ?? c.workloadId } } : {}),
    ...(op ? { operation: { id: op.id, type: op.type as 'onboard' | 'offboard' } } : {}),
  };
}

export function exclusionView(d: Demo, e: Demo['exclusions'][number], now: number): Exclusion {
  const active = activeExclusions(d, now).some((x) => x.id === e.id);
  return {
    ...e, ...(e.paused ? { paused: e.paused.map((p) => ({ ...p, name: d.workloads.find((w) => w.workloadId === p.workloadId)?.name ?? p.workloadId })) } : {}),
    expired: !e.liftedAt && !active, lifting: Boolean(e.liftedAt),
  };
}

export function operationView(op: DemoOperation, now: number): Operation {
  const status = operationStatus(op, now);
  const steps = op.steps.map((s) => {
    const attempts = s.every ? 1 + Math.floor((Math.min(now, s.end) - s.start) / s.every) : 0;
    const extra = { ...(s.detail ? { detail: s.detail } : {}), ...(attempts > 1 ? { attempts } : {}) };
    if (s.end <= now) return { name: s.name, status: s.outcome, ...(s.outcome === 'skipped' ? {} : { startedAt: iso(s.start), finishedAt: iso(s.end) }), ...extra };
    if (s.start <= now) return { name: s.name, status: 'running' as const, startedAt: iso(s.start), ...extra };
    return { name: s.name, status: 'pending' as const };
  });
  const times = op.steps.flatMap((s) => [s.start, s.end]).filter((t) => Number.isFinite(t) && t <= now);
  const last = times.length ? Math.max(...times) : op.createdAt;
  const cursor = status === 'succeeded' ? steps.length : Math.max(0, steps.findIndex((s) => s.status !== 'done' && s.status !== 'skipped'));
  return {
    id: op.id, type: op.type, target: op.target, input: op.input, ...(op.context ? { context: op.context } : {}), status, steps, cursor, by: op.by,
    createdAt: iso(op.createdAt), updatedAt: iso(last), ...(status !== 'running' ? { finishedAt: iso(last) } : {}), ...(status === 'failed' && op.error ? { error: op.error } : {}),
    // Kept from its offboard step on, as the engine keeps it: also while a later step runs, or once one failed.
    ...(op.result && steps.some((s) => s.name === 'offboard' && s.status === 'done') ? { result: op.result } : {}),
  };
}

// A standalone workload's Activity history; an HTTP workload has none (the API's 404).
export function workloadActivity(_d: Demo, w: DemoWorkload, now: number) {
  if (!isStandaloneDemo(w)) fail(404, 'not_found', `workload ${w.workloadId} is an HTTP workload: its requests are on its idle window card`);
  return standaloneActivity(w, now, (from, to) => historyView(w.entries, from, to), replayWindows);
}
