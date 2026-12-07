// What the dashboard's actions change in the demo (npm run dev:mock), validated and audited as the API does.
import type { Candidate, DiscoveryConfig } from '@dormeto/discovery/types';
import type { DescriptionInfo, Pause } from '../types';
import { JOIN_PROBLEM, isEndedDays, isJoinMinutes } from '../schedule';
import { AVAILABLE, GOOGLE_AVAILABLE } from './fixtures';
import { knowsLevels, putRouterDefaults, putWorkloadLevels } from './levels';
import { descriptionProblem } from '@dormeto/fleet/description';
import { groupNameProblem, tagsProblem } from '../tags';
import { grantRowsProblem } from '../groups';
import { rowsOf } from '../tags';
import { cloudOf, isCandidateRegion } from '@dormeto/fleet/clouds';
import { ACCOUNTS, ME, accountName } from './org';
import {
  addOperation, audited, change, fail, googleVerdict, hasHibernation, hibernationOf, googlePathsOf, matches, onboardEffect, plan, operationStatus, restatus, routerIn, routerOf, runRecord, workloadOf,
  type Demo, type DemoGroup, type DemoOperation, type DemoRouter, type DemoWorkload, type WorkflowType,
  knowsRecurrences, routerSettingsView,
} from './state';
import { leftDown, operationView } from './views';
import { MINUTE, SECOND, iso } from './util';

type Body = Record<string, unknown>;
const ACCOUNT = /^\d{12}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const ROLES = ['viewer', 'operator', 'admin', 'member'];
const CLUSTER_STEPS = ['access entries', 'kubernetes proxies', 'check clusters'];

// --- Pauses, naps and wakes ----------------------------------------------------------------------------------------------

function reasonIn(body: Body, max = 256): string {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > max) fail(400, 'bad_request', `reason required, at most ${max} characters`);
  return reason;
}
function aheadIn(body: Body, key: string, now: number): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value)) || Date.parse(value) <= now) fail(400, 'bad_request', `${key} must be a date in the future`);
  return new Date(Date.parse(value as string)).toISOString();
}
function pauseRequest(body: Body, now: number) {
  const reason = reasonIn(body);
  const until = aheadIn(body, 'until', now);
  if (body.keepAsleep !== undefined && typeof body.keepAsleep !== 'boolean') fail(400, 'bad_request', 'keepAsleep must be true or false');
  const keepAsleep = body.keepAsleep === true;
  const text = (woken: string[]) => [reason, ...(until ? [`until ${until}`] : []), ...(keepAsleep ? ['keep asleep'] : []), ...(woken.length ? [`woken ${woken.join(', ')}`] : [])].join('; ');
  return { reason, until, keepAsleep, text };
}

// A wake from the manager: started now, or once the nap in progress ends.
function wake(w: DemoWorkload, cause: string, now: number): boolean {
  if (w.state === 'NAPPING') {
    w.pendingWake = true;
    return true;
  }
  if (w.state !== 'ASLEEP' && w.state !== 'FAILED') return false;
  change(w, 'WAKING', now, { cause, by: ME });
  return true;
}
// Requests stop with a pause lifted: the workload naps again once idle.
const settle = (w: DemoWorkload, now: number) => {
  if (w.activeUntil !== Infinity) w.activeUntil = Math.max(w.activeUntil, now);
};

export function pauseRouter(d: Demo, r: DemoRouter, body: Body, now: number) {
  const { reason, until, keepAsleep, text } = pauseRequest(body, now);
  return audited(d, 'router-pause', r.name, () => {
    if (r.pauses.length) fail(409, 'conflict', `router ${r.name} is already paused`);
    r.pauses = [{ scope: 'router', by: ME, at: iso(now), reason, until: until ?? null, keepAsleep }];
    const woken = keepAsleep ? [] : d.workloads.filter((w) => w.router === r.name && wake(w, 'pause', now));
    return { result: text(woken.map((w) => w.workloadId)), response: { woken: woken.map((w) => w.name) } };
  });
}

export function resumeRouter(d: Demo, r: DemoRouter, now: number) {
  return audited(d, 'router-resume', r.name, () => {
    const resumed = r.pauses.length > 0;
    r.pauses = [];
    for (const w of d.workloads) if (w.router === r.name) settle(w, now);
    return { result: resumed ? 'resumed' : 'not paused', response: { resumed } };
  });
}

export function workloadAction(d: Demo, router: string, id: string, action: string, body: Body, now: number) {
  const w = workloadOf(d, router, id);
  const target = `${router}/${id}`;
  const routerPaused = d.routers.find((r) => r.name === router)?.pauses.length;
  switch (action) {
    case 'nap':
      return audited(d, 'nap', target, () => {
        if (w.pauses.length || routerPaused) fail(409, 'conflict', 'workload paused: never napped until resumed');
        if (w.state !== 'AWAKE') fail(409, 'conflict', `not awake: ${w.state}`);
        change(w, 'NAPPING', now, { cause: 'manager', by: ME });
        w.activeUntil = now;
        w.lastRequestAt = now - 4 * MINUTE;
        return { result: 'requested', response: { accepted: true } };
      });
    case 'wake':
      return audited(d, 'wake', target, () => {
        // Someone looks at it for a few minutes, then it naps once idle.
        if (wake(w, 'manager', now) && w.activeUntil !== Infinity) w.activeUntil = now + 3 * MINUTE + w.wakeMs;
        return { result: w.pendingWake ? 'NAPPING, woken after the nap' : w.state, response: { state: w.state } };
      });
    case 'pause': {
      const { reason, until, keepAsleep, text } = pauseRequest(body, now);
      return audited(d, 'pause', target, () => {
        if (w.pauses.some((p) => !p.exclusionId)) fail(409, 'conflict', 'already paused');
        w.pauses.push({ scope: 'workload', by: ME, at: iso(now), reason, until: until ?? null, keepAsleep });
        const woken = !keepAsleep && wake(w, 'pause', now) ? [w.workloadId] : [];
        return { result: text(woken), response: { woken } };
      });
    }
    case 'resume':
      return audited(d, 'resume', target, () => {
        const before = w.pauses.length;
        w.pauses = w.pauses.filter((p) => p.exclusionId);
        settle(w, now);
        return { result: before > w.pauses.length ? 'resumed' : 'not paused', response: { resumed: before > w.pauses.length } };
      });
    case 'rename': {
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      // eslint-disable-next-line no-control-regex
      if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) fail(400, 'bad_request', 'name required: at most 64 characters, no control characters');
      return audited(d, 'rename', target, () => {
        if (w.source === 'terraform') fail(409, 'conflict', `workload ${id} written by Terraform: rename it in its workload module`);
        w.name = name;
        return { result: name, response: { workloadId: w.workloadId, name } };
      });
    }
  }
  return fail(404, 'not_found', `no route for POST /api/workloads/${router}/${id}/${action}`);
}

// --- Operations ----------------------------------------------------------------------------------------------------------

const conflict = (d: Demo, now: number, same: (op: DemoOperation) => boolean) => {
  const running = d.operations.find((op) => operationStatus(op, now) === 'running' && same(op));
  if (running) fail(409, 'conflict', `another operation is running on this target: ${running.id}`, { operationId: running.id });
};
const commandRole = (account: string) => {
  const a = ACCOUNTS.find((x) => x.id === account);
  if (a && !a.command) fail(409, 'no_access', `account ${account}: its command role DmtCommandRole cannot be assumed (AccessDenied); see the Organization access page`);
};
const newRouterName = (account: string, region: string) => `dmtr-${accountName(account)}-${region}`;
const newRouter = (account: string, region: string, at: number): DemoRouter => ({
  name: newRouterName(account, region), cloud: 'aws', account, region, source: 'manager', ...AVAILABLE, installedAt: at, metrics: false,
  concurrency: { limit: 1000, needed: 6, worstCase: 12 }, peak: 1, clusters: [], ownLists: [], pauses: [], hibernate: null, joinMinutes: null, settingsBy: null, settingsAt: null, readsManager: true, reporting: true, description: null,
  page: null,
});

const googleScope = (path: string) => /\/regions\/([^/]+)\//.exec(path)?.[1] ?? 'global';
// The project's router a Google Cloud candidate goes through: the named one, else the one of its region (a `global` candidate: the
// project's only one).
function googleRouterFor(d: Demo, c: Candidate, named: unknown): DemoRouter {
  if (typeof named === 'string' && named) {
    const router = routerOf(d, named);
    if (router.cloud !== 'gcp' || router.account !== c.account) fail(400, 'bad_request', `${named} is not a router of the project ${c.account}`);
    return router;
  }
  const routers = d.routers.filter((r) => r.cloud === 'gcp' && r.account === c.account && (c.region === 'global' || r.region === googleScope(c.id)));
  if (routers.length === 0) fail(409, 'conflict', `no router of the manager in ${c.account}${c.region === 'global' ? '' : `/${c.region}`}: dormeto gcp routers install`);
  if (routers.length > 1) fail(400, 'bad_request', `${c.account} has several routers (${routers.map((r) => r.name).join(', ')}): router is required`);
  return routers[0]!;
}

// A Google Cloud onboarding (engine plan): through the project's router, the tag binding between its preview and its onboarding.
function startGoogleOnboarding(d: Demo, c: Candidate, body: Body, name: string | undefined, now: number, id: string) {
  const router = googleRouterFor(d, c, body.router);
  const service = c.backendService ?? c.id;
  const urlMap = c.urlMap ?? '';
  conflict(d, now, (o) => o.target.backendService === service);
  const databases = (Array.isArray(body.databases) ? body.databases : []) as { kind: string; id: string }[];
  const bad = databases.find((x) => x.kind !== 'cloudsql-instance');
  if (bad) fail(400, 'bad_request', `databases: ${bad.kind} is not a Cloud SQL instance (cloudsql-instance)`);
  const types = (body.settings as { fallbackInstanceTypes?: unknown } | undefined)?.fallbackInstanceTypes;
  const typesProblem = types === undefined ? null : fallbackTypesProblem(types, 'gcp');
  if (typesProblem) fail(400, 'bad_request', typesProblem);
  const vm = c.backend?.kind === 'asg' ? 'a managed instance group' : 'a VM';
  const op: Omit<DemoOperation, 'applied'> = {
    id, type: 'onboard', target: { account: c.account, region: router.region, router: router.name, backendService: service, urlMap, projectNumber: '1034397096264' },
    input: { candidateId: c.id, ...(name ? { name } : {}), settings: body.settings ?? {}, databases, ...(body.tags !== undefined ? { tags: body.tags } : {}) }, context: { name: name ?? c.targetGroup ?? c.id, router: router.name },
    by: ME, createdAt: now,
    steps: plan('onboard', now, {
      cloud: 'gcp', details: {
        'find router': `${router.name} ${router.version}`, preview: `${vm}${databases.length ? ` and ${databases.length} Cloud SQL instance${databases.length === 1 ? '' : 's'}` : ''}, the waker backend service to create`,
        tag: `dormeto/managed bound to ${vm}${databases.length ? ' and its Cloud SQL instances' : ''}`,
      },
    }),
  };
  return startedOperation(d, op, `${c.id}${name ? ` as ${name}` : ''}`, now);
}

function startedOperation(d: Demo, op: Omit<DemoOperation, 'applied'>, target: string, now: number) {
  return audited(d, `operation-${op.type}`, target, () => {
    const created = addOperation(d, op);
    if (op.type === 'onboard') created.effect = onboardEffect(d, String(op.input.candidateId), created);
    return { result: `started ${op.id}`, response: { operation: operationView(created, now) } };
  });
}

export function startOperation(d: Demo, body: Body, now: number) {
  const type = String(body.type ?? '') as WorkflowType;
  if (!['onboard', 'offboard', 'install-router', 'upgrade-router', 'uninstall-router'].includes(type)) {
    fail(400, 'bad_request', 'type must be onboard, offboard, install-router, upgrade-router or uninstall-router');
  }
  const id = crypto.randomUUID();
  let op: Omit<DemoOperation, 'applied'>;
  let target: string;
  if (type === 'onboard') {
    const c = d.candidates.find((x) => x.id === body.candidateId) ?? fail(400, 'bad_request', `unknown candidate: ${String(body.candidateId)}`);
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    if (name && name.length > 64) fail(400, 'bad_request', 'name: at most 64 characters');
    const tagsError = body.tags === undefined ? null : tagsProblem(body.tags as Record<string, string>);
    if (tagsError) fail(400, 'bad_request', tagsError);
    if (cloudOf(c.account) === 'gcp') {
      if (c.status !== 'pending-onboarding') fail(409, 'conflict', `${c.targetGroup ?? c.id} is not to onboard (${c.status}${c.statusReason ? `: ${c.statusReason}` : ''})`);
      return startGoogleOnboarding(d, c, body, name, now, id);
    }
    commandRole(c.account);
    if (c.status !== 'pending-onboarding') fail(409, 'conflict', `${c.targetGroup ?? c.id} is not to onboard (${c.status})`);
    conflict(d, now, (o) => o.target.targetGroupArn === c.targetGroupArn);
    const router = routerIn(d, c.account, c.region);
    const kubernetes = c.backend?.kind === 'k8s';
    op = {
      id, type, target: { account: c.account, region: c.region, targetGroupArn: c.targetGroupArn ?? c.id, loadBalancerArn: c.loadBalancerArn ?? '' },
      input: { candidateId: c.id, ...(name ? { name } : {}), settings: body.settings ?? {}, databases: body.databases ?? [], ...(body.tags !== undefined ? { tags: body.tags } : {}) }, context: { name: name ?? c.targetGroup ?? c.id },
      by: ME, createdAt: now,
      steps: plan('onboard', now, {
        skip: (s) => (router ? s.startsWith('install ') || s === 'register router' : false) || (!kubernetes && CLUSTER_STEPS.includes(s)),
        details: {
          'find router': router ? `${router.name} ${router.version}` : `none: installing ${newRouterName(c.account, c.region)} ${AVAILABLE.version}`,
          preview: `${c.rules.length} rule${c.rules.length === 1 ? '' : 's'}, the waker target group to create`,
          ...(kubernetes ? { 'check clusters': `${c.backend?.kubernetes?.cluster ?? 'cluster'}: reachable, every right` } : {}),
        },
      }),
    };
    target = `${c.id}${name ? ` as ${name}` : ''}`;
  } else if (type === 'install-router') {
    const account = String(body.account ?? '');
    const region = String(body.region ?? '');
    if (!ACCOUNT.test(account) || !REGION.test(region)) fail(400, 'bad_request', 'account (12 digits) and region required');
    if (!ACCOUNTS.some((a) => a.id === account)) fail(404, 'not_found', `unknown account or region: ${account}/${region}`);
    commandRole(account);
    const existing = routerIn(d, account, region);
    if (existing) fail(409, 'conflict', `${existing.name} is already installed in ${account}/${region}`);
    conflict(d, now, (o) => o.target.account === account && o.target.region === region && o.type.endsWith('-router'));
    op = {
      id, type, target: { account, region }, input: { account, region }, by: ME, createdAt: now,
      steps: plan(type, now, { skip: (s) => CLUSTER_STEPS.includes(s), details: { 'find router': `none: installing ${newRouterName(account, region)} ${AVAILABLE.version}`, 'verify router': `${AVAILABLE.version} (${AVAILABLE.build})` } }),
      effect: (at) => { if (!routerIn(d, account, region)) d.routers.push(newRouter(account, region, at)); },
    };
    target = `${account}/${region}`;
  } else {
    const router = routerOf(d, String(body.router ?? ''));
    const where = { account: router.account, region: router.region };
    conflict(d, now, (o) => o.target.account === router.account && o.target.region === router.region && (o.type.endsWith('-router') || (body.workloadId !== undefined && o.target.workloadId === body.workloadId)));
    if (type === 'offboard') {
      const w = workloadOf(d, router.name, String(body.workloadId ?? ''));
      if (router.cloud === 'gcp') {
        // The router's `cli-only` answer (gcp/src/actions.mjs): what only the CLI undoes is refused before anything changes.
        if (w.backends.some((b) => b.kind === 'k8s')) {
          fail(409, 'cli-only', `cannot offboard ${w.workloadId} through the manager: a GKE workload's Kubernetes access is the CLI's to remove: dormeto gcp workloads offboard ${w.workloadId} --project ${router.account} --region ${router.region}`);
        }
      }
      // The workload is woken first (paused), then its instrumentation removed. Forced (`force: true`, as the API takes it), one
      // that is down is not woken: its wake is skipped, and the operation says what stays down.
      const google = router.cloud === 'gcp';
      if (body.force !== undefined && typeof body.force !== 'boolean') fail(400, 'bad_request', 'force: must be true or false');
      const forced = body.force === true;
      // The demo's AWS routers that know the levels stand for the ones that offboard with force (router 0.46.0).
      if (forced && !google && !knowsLevels(router.version)) fail(409, 'conflict', `router ${router.name} is older than 0.46.0: upgrade it to offboard with force`);
      const down = forced && w.state !== 'AWAKE';
      const notWoken = `forced: it is ${w.state} and is not woken`;
      // AWS's router refuses a wake or a nap in flight even so (its `conflict`): the offboard step fails with its words.
      // The router has paused it by then (reason offboarding, its scheduled wakes held), which the failure says, as the engine does.
      const refused = down && !google && (w.state === 'WAKING' || w.state === 'NAPPING');
      const busy = refused ? `cannot offboard ${w.workloadId}: it is ${w.state}, try again once it is done; the workload stays paused (reason offboarding): never napped and its scheduled wakes held until it is resumed or offboarded again` : null;
      if (refused) w.pauses = [...w.pauses.filter((p) => p.exclusionId), { scope: 'workload', by: ME, at: iso(now), reason: 'offboarding', until: null, keepAsleep: true }];
      const left = down ? leftDown(w) : null;
      const did = google ? 'restore URL map, waker backend service, workload configuration' : 'restore rules, waker target group, untag backends, workload configuration';
      if (!down) wake(w, 'pause', now);
      op = {
        id, type, target: { ...where, router: router.name, workloadId: w.workloadId }, input: { router: router.name, ...where, workloadId: w.workloadId, ...(forced ? { force: true } : {}) }, context: { name: w.name },
        by: ME, createdAt: now,
        steps: left
          ? plan(type, now, {
            ...(google ? { cloud: 'gcp' as const } : {}), skip: (step) => step === 'pause' || step === 'wait awake',
            details: { locate: router.name, pause: notWoken, 'wait awake': notWoken, offboard: [did, left.detail].filter(Boolean).join('; ') }, ...(busy ? { fail: { step: 'offboard', detail: busy } } : {}),
          })
          : plan(type, now, { ...(google ? { cloud: 'gcp' as const } : {}), details: { locate: router.name, 'wait awake': 'awake' }, slow: { step: 'wait awake', ms: Math.min(w.wakeMs, 90 * SECOND) + 5 * SECOND, every: 10 * SECOND } }),
        ...(busy ? { error: `offboard: ${busy}` } : left ? { result: left.result } : {}),
        effect: (at) => {
          d.workloads = d.workloads.filter((x) => x !== w);
          const c = d.candidates.find((x) => x.workloadId === w.workloadId && x.account === w.account && (google || x.region === w.region));
          if (c) {
            const { workloadId: _w, ...rest } = c;
            const released: Candidate = { ...rest, eligibility: 'eligible', rules: c.rules.map((x) => ({ ...x, managed: false })) };
            d.candidates = d.candidates.map((x) => (x === c ? released : x));
          }
          restatus(d, at);
        },
      };
      target = `${router.name}/${w.workloadId}`;
    } else if (type === 'upgrade-router' && router.cloud === 'gcp') {
      // A Google Cloud router upgrades itself when its verdict allows it; else the API's 409 with the verdict's sentence.
      const verdict = googleVerdict(router);
      if (!verdict.possible) fail(409, 'conflict', verdict.text ?? `router ${router.name} is up to date: it runs ${router.version}`);
      const to = (verdict as { to: string }).to;
      op = {
        id, type, target: where, input: { ...where, version: to }, by: ME, createdAt: now,
        // The router's upgrade is read every 10 s until it ends.
        steps: plan(type, now, {
          cloud: 'gcp', slow: { step: 'upgrade', ms: 40 * SECOND, every: 10 * SECOND },
          details: { 'find router': `${router.name} ${router.version}`, upgrade: `router ${to}`, 'verify router': `${to} (${GOOGLE_AVAILABLE.build})` },
        }),
        effect: () => Object.assign(router, { version: to, build: GOOGLE_AVAILABLE.build }),
      };
      target = router.name;
    } else {
      if (router.source === 'terraform') fail(409, 'conflict', `${router.name} is written in Terraform: change it with its router module`);
      if (type === 'upgrade-router') {
        if (router.version === AVAILABLE.version) fail(409, 'conflict', `${router.name} already runs ${AVAILABLE.version}`);
        op = {
          id, type, target: where, input: where, by: ME, createdAt: now,
          steps: plan(type, now, { skip: (s) => !router.clusters.length && CLUSTER_STEPS.includes(s), details: { 'find router': `${router.name} ${router.version}`, 'verify router': `${AVAILABLE.version} (${AVAILABLE.build})` } }),
          effect: () => Object.assign(router, { version: AVAILABLE.version, build: AVAILABLE.build }),
        };
      } else {
        const count = d.workloads.filter((w) => w.router === router.name).length;
        op = {
          id, type, target: where, input: where, by: ME, createdAt: now,
          steps: plan(type, now, { details: { 'find router': router.name }, ...(count ? { fail: { step: 'check empty', detail: `${count} workload${count === 1 ? '' : 's'}: offboard them first` } } : {}) }),
          ...(count ? { error: `check empty: ${router.name} still has ${count} workload${count === 1 ? '' : 's'}: offboard them first` } : {}),
          effect: () => { d.routers = d.routers.filter((r) => r !== router); },
        };
      }
      target = router.name;
    }
  }
  return startedOperation(d, op, target, now);
}

// --- Exclusions ----------------------------------------------------------------------------------------------------------

const ARNS = {
  'target-group': /^arn:aws[\w-]*:elasticloadbalancing:([a-z0-9-]+):(\d{12}):targetgroup\/([^/]+)\/[0-9a-f]+$/,
  'load-balancer': /^arn:aws[\w-]*:elasticloadbalancing:([a-z0-9-]+):(\d{12}):loadbalancer\/app\/([^/]+)\/[0-9a-f]+$/,
};
// Google Cloud's: `projects/<project>/(global|regions/<region>)/(backendServices|urlMaps)/<name>`.
const PATHS = {
  'target-group': /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/(global|regions\/[a-z]+-[a-z]+\d+)\/backendServices\/([a-z]([-a-z0-9]{0,61}[a-z0-9])?)$/,
  'load-balancer': /^projects\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/(global|regions\/[a-z]+-[a-z]+\d+)\/urlMaps\/([a-z]([-a-z0-9]{0,61}[a-z0-9])?)$/,
};
const KIND_TEXT = { 'target-group': 'target group', 'load-balancer': 'load balancer', account: 'account', resource: 'resource' } as const;
// A standalone resource's ARN: its region, account and the router's id (the API's RESOURCE_ARN).
const RESOURCE_ARN = /^arn:aws[a-z-]*:(?:ec2|autoscaling|ecs|rds):([a-z0-9-]+):(\d{12}):(?:instance\/|autoScalingGroup:[0-9a-f-]+:autoScalingGroupName\/|service\/|db:|cluster:)(.+)$/;

export function createExclusion(d: Demo, body: Body, now: number) {
  const t = (body.target ?? {}) as { kind?: string; arn?: string; path?: string; account?: string };
  let target: Demo['exclusions'][number]['target'];
  if (t.kind === 'account') {
    if (!ACCOUNT.test(String(t.account ?? '')) && cloudOf(String(t.account ?? '')) !== 'gcp') fail(400, 'bad_request', 'target.account must be a 12-digit account ID or a project ID');
    target = { kind: 'account', account: t.account!, name: cloudOf(t.account!) === 'gcp' ? t.account! : accountName(t.account!) };
  } else if ((t.kind === 'target-group' || t.kind === 'load-balancer') && t.path !== undefined) {
    const parsed = PATHS[t.kind].exec(t.path) ?? fail(400, 'bad_request', `target.path must be the path of a ${t.kind === 'target-group' ? 'backend service' : 'URL map'}`);
    const region = parsed[2]!.startsWith('regions/') ? parsed[2]!.slice('regions/'.length) : 'global';
    if (cloudOf(parsed[1]!) !== 'gcp' || !isCandidateRegion('gcp', region)) fail(400, 'bad_request', 'target.path must name a Google Cloud project and region');
    target = { kind: t.kind, path: t.path, account: parsed[1]!, region, name: parsed[3]! };
  } else if (t.kind === 'target-group' || t.kind === 'load-balancer') {
    const parsed = ARNS[t.kind].exec(String(t.arn ?? '')) ?? fail(400, 'bad_request', `target.arn must be the ARN of an application ${KIND_TEXT[t.kind]}`);
    target = { kind: t.kind, arn: t.arn!, account: parsed[2]!, region: parsed[1]!, name: parsed[3]! };
  } else if (t.kind === 'resource') {
    const parsed = RESOURCE_ARN.exec(String(t.arn ?? '')) ?? fail(400, 'bad_request', 'target.arn must be the ARN of an EC2 instance, an Auto Scaling group, an ECS service, an RDS instance or an Aurora cluster');
    target = { kind: 'resource', arn: t.arn!, account: parsed[2]!, region: parsed[1]!, name: parsed[3]! };
  } else {
    return fail(400, 'bad_request', 'target.kind must be target-group, load-balancer, account, resource');
  }
  const reason = reasonIn(body, 246);
  const expiresAt = aheadIn(body, 'expiresAt', now);
  const text = `${KIND_TEXT[target.kind]} ${target.name}${target.kind === 'account' && target.name !== target.account ? ` (${target.account})` : ''}`;
  return audited(d, 'exclude', text, () => {
    const exclusion: Demo['exclusions'][number] = { id: crypto.randomUUID(), target, reason, by: ME, at: iso(now), ...(expiresAt ? { expiresAt } : {}) };
    d.exclusions.push(exclusion);
    // Its managed workloads are woken and never napped until offboarded.
    const paused = d.workloads.filter((w) => matches(exclusion, { ...w, ...googlePathsOf(w) }));
    for (const w of paused) {
      const pause: Pause = { scope: 'workload', by: ME, at: iso(now), reason: `excluded: ${reason}`, until: expiresAt ?? null, keepAsleep: false, exclusionId: exclusion.id };
      w.pauses.push(pause);
      wake(w, 'pause', now);
    }
    if (paused.length) exclusion.paused = paused.map((w) => ({ router: w.router, workloadId: w.workloadId, account: w.account, region: w.region }));
    const candidates = restatus(d, now);
    const op = addOperation(d, {
      id: crypto.randomUUID(), type: 'exclude', target: { exclusionId: exclusion.id, account: target.account }, input: { exclusionId: exclusion.id }, by: ME, createdAt: now,
      steps: plan('exclude', now, { details: { 'pause workloads': paused.length ? `${paused.length} paused: ${paused.map((w) => w.name).join(', ')}` : `no managed workload in ${target.account}` } }),
    });
    return { result: [reason, ...(expiresAt ? [`until ${expiresAt}`] : []), `operation ${op.id}`].join('; '), response: { exclusion, candidates, operation: operationView(op, now) } };
  });
}

export function liftExclusion(d: Demo, id: string, now: number) {
  const exclusion = d.exclusions.find((e) => e.id === id) ?? fail(404, 'not_found', `unknown exclusion: ${id}`);
  return audited(d, 'exclusion-lift', `${KIND_TEXT[exclusion.target.kind]} ${exclusion.target.name}`, () => {
    for (const w of d.workloads) {
      if (!w.pauses.some((p) => p.exclusionId === id)) continue;
      w.pauses = w.pauses.filter((p) => p.exclusionId !== id);
      settle(w, now);
    }
    d.exclusions = d.exclusions.filter((e) => e !== exclusion);
    const candidates = restatus(d, now);
    const op = addOperation(d, {
      id: crypto.randomUUID(), type: 'lift-exclusion', target: { exclusionId: id, account: exclusion.target.account }, input: { exclusionId: id }, by: ME, createdAt: now,
      steps: plan('lift-exclusion', now, { details: { 'resume workloads': exclusion.paused?.length ? `${exclusion.paused.length} resumed` : 'no workload paused' } }),
    });
    return { result: `${exclusion.reason}; operation ${op.id}`, response: { candidates, operation: operationView(op, now) } };
  });
}

// --- Discovery -----------------------------------------------------------------------------------------------------------

export function runDiscovery(d: Demo, now: number) {
  return audited(d, 'discovery-run', 'discovery', () => {
    if (d.runs.at(-1)?.record.status === 'running') fail(409, 'conflict', 'a discovery run is in progress');
    const record = runRecord(d, now, now, 'manual', ME);
    d.runs.push({ record: { ...record, status: 'running', targets: [], emptyPairs: 0, skipped: [] }, finishAt: now + 9 * SECOND });
    return { result: 'requested', response: { accepted: true } };
  });
}

export function changeDismissal(d: Demo, action: 'dismiss' | 'restore', body: Body, now: number) {
  const ids = body.ids;
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some((x) => typeof x !== 'string')) fail(400, 'bad_request', 'ids must be a list of 1 to 100 candidate IDs');
  const found = (ids as string[]).map((x) => d.candidates.find((c) => c.id === x));
  const missing = (ids as string[]).filter((_, i) => !found[i]);
  if (missing.length) fail(404, 'not_found', `unknown candidates: ${missing.join(', ')}`);
  const note = typeof body.note === 'string' ? body.note.slice(0, 256) : undefined;
  return audited(d, `discovery-${action}`, (ids as string[]).join(' '), () => {
    for (const c of found as Candidate[]) {
      if (action === 'dismiss') c.dismissed = { by: ME, at: iso(now), ...(note ? { note } : {}) };
      else delete c.dismissed;
    }
    restatus(d, now);
    return { result: `${found.length} candidate${found.length === 1 ? '' : 's'}`, response: { candidates: found } };
  });
}

export function putConfig(d: Demo, body: Body, now: number) {
  const c = body as unknown as DiscoveryConfig;
  const errors: string[] = [];
  if (c.version !== 1) errors.push('version: must be 1');
  if (c.mode !== 'organization' && c.mode !== 'account') errors.push('mode: must be "organization" or "account"');
  if (!Array.isArray(c.regions) || !c.regions.length || c.regions.some((r) => r !== '*' && !REGION.test(r))) errors.push('regions: region names (eu-west-1), or ["*"] for every region');
  if (!Number.isInteger(c.refreshHours) || c.refreshHours < 1 || c.refreshHours > 168) errors.push('refreshHours: must be an integer from 1 to 168');
  const names = new Set<string>();
  (Array.isArray(c.filters) ? c.filters : []).forEach((f, i) => {
    const name = typeof f.name === 'string' ? f.name.trim() : '';
    if (!name || name.length > 64) errors.push(`filters[${i}].name: required, at most 64 characters`);
    else if (names.has(name)) errors.push(`filters[${i}]: duplicate filter name "${name}"`);
    names.add(name);
    if (!Array.isArray(f.include) || !f.include.length) errors.push(`filters[${i}].include: at least one criterion`);
    for (const [j, criterion] of [...(f.include ?? []), ...(f.exclude ?? [])].entries()) {
      if (criterion.accountIds?.some((a) => !ACCOUNT.test(a))) errors.push(`filters[${i}] criterion ${j + 1}: accountIds must be 12-digit account IDs`);
    }
  });
  for (const [i, g] of (c.globalExcludes ?? []).entries()) {
    if (g.accountIds?.some((a) => !ACCOUNT.test(a))) errors.push(`globalExcludes[${i}].accountIds: 12-digit account IDs`);
  }
  if (errors.length) fail(400, 'bad_request', 'invalid configuration', { errors });
  const filters = c.filters.length;
  const summary = `${filters} filter${filters === 1 ? '' : 's'}, ${c.globalExcludes.length} global exclude${c.globalExcludes.length === 1 ? '' : 's'}, regions ${c.regions.join(' ')}`;
  return audited(d, 'discovery-config', 'discovery', () => {
    d.config = { config: structuredClone(c), updatedAt: iso(now), updatedBy: ME };
    return { result: summary, response: { config: d.config.config } };
  });
}

// --- Users, preferences, savings settings --------------------------------------------------------------------------------

export function userAction(d: Demo, method: string, email: string | undefined, b: string | undefined, action: string | undefined, body: Body, now: number) {
  if (method === 'GET' && !email) return { users: d.users };
  if (method === 'POST' && !email) {
    const address = String(body.email ?? '').trim().toLowerCase();
    if (!EMAIL.test(address)) fail(400, 'bad_request', 'valid email required');
    const role = String(body.role ?? '');
    if (!ROLES.includes(role)) fail(400, 'bad_request', 'role must be viewer, operator, admin or member');
    const groups = knownGroups(d, body.groups ?? []);
    return audited(d, 'invite', address, () => {
      if (d.users.some((u) => u.email === address)) fail(409, 'conflict', `${address} already has an account`);
      d.users.push({ email: address, role, status: 'FORCE_CHANGE_PASSWORD', enabled: true, createdAt: iso(now), mfa: false, groups });
      return { result: `${role}, sent`, response: { email: address, role, invitation: 'sent' } };
    });
  }
  const address = (email ?? '').toLowerCase();
  const user = d.users.find((u) => u.email === address) ?? fail(404, 'not_found', `unknown user: ${address}`);
  const notSelf = () => { if (address === d.me.email) fail(409, 'conflict', 'you cannot change your own account'); };
  if (method === 'PUT' && b === 'role' && !action) {
    const role = String(body.role ?? '');
    if (!ROLES.includes(role)) fail(400, 'bad_request', 'role must be viewer, operator, admin or member');
    return audited(d, 'role', address, () => { notSelf(); user.role = role; return { result: role, response: { email: address, role } }; });
  }
  if (method === 'PUT' && b === 'groups' && !action) {
    const groups = knownGroups(d, body.groups);
    return audited(d, 'user-groups', address, () => { user.groups = groups; return { result: groups.join(', ') || 'none', response: { email: address, groups } }; });
  }
  if (method === 'POST' && b === 'resend' && !action) return audited(d, 'resend', address, () => ({ result: 'sent', response: { email: address, invitation: 'sent' } }));
  if (method === 'POST' && (b === 'enable' || b === 'disable') && !action) {
    return audited(d, b, address, () => { notSelf(); user.enabled = b === 'enable'; return { result: 'done', response: { email: address, enabled: user.enabled } }; });
  }
  if (method === 'POST' && b === 'mfa' && action === 'reset') {
    return audited(d, 'mfa-reset', address, () => {
      notSelf();
      const deleted = Boolean(user.mfa);
      user.mfa = false;
      return { result: deleted ? 'reset, authenticator deleted' : 'reset, no authenticator deleted', response: { email: address, mfa: false, tokenDeleted: deleted } };
    });
  }
  return fail(404, 'not_found', `no route for ${method} /api/users/${[email, b, action].filter(Boolean).join('/')}`);
}

// --- Tags and groups (R11) -----------------------------------------------------------------------------------------------

function knownGroups(d: Demo, value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((g) => typeof g === 'string')) fail(400, 'bad_request', 'groups: an array of group names');
  const unknown = (value as string[]).find((g) => !d.groups.some((x) => x.name === g));
  if (unknown) fail(400, 'bad_request', `unknown group: ${unknown}`);
  return [...new Set(value as string[])];
}

export function setTags(d: Demo, router: string, id: string, body: Body) {
  const w = workloadOf(d, router, id);
  const problem = tagsProblem(body.tags as Record<string, string>);
  if (problem) fail(400, 'bad_request', problem);
  return audited(d, 'tags', `${router}/${id}`, () => {
    if (w.source === 'terraform') fail(409, 'conflict', `workload ${id} was written by Terraform: set tags in its workload module`);
    w.tags = { ...(body.tags as Record<string, string>) };
    return { result: Object.entries(w.tags).map(([k, v]) => `${k}=${v}`).join(', ') || 'no tags', response: { workloadId: id, tags: w.tags } };
  });
}

export function groupsAction(d: Demo, method: string, name: string | undefined, body: Body, now: number) {
  if (method === 'GET' && !name) return { groups: d.groups };
  const checked = (current: Pick<DemoGroup, 'description' | 'grants'>) => {
    if (body.description !== undefined && (typeof body.description !== 'string' || [...body.description].length > 200)) fail(400, 'bad_request', 'description: at most 200 characters');
    if (body.grants !== undefined) {
      const grants = body.grants as DemoGroup['grants'];
      const problem = Array.isArray(grants) ? grantRowsProblem(grants.map((g) => ({ rows: rowsOf(g.tags), permissions: g.permissions }))) : 'grants: an array';
      if (problem) fail(400, 'bad_request', problem);
    }
    return { description: (body.description as string | undefined)?.trim() ?? current.description, grants: (body.grants as DemoGroup['grants'] | undefined) ?? current.grants };
  };
  if (method === 'POST' && !name) {
    const problem = groupNameProblem(String(body.name ?? ''));
    if (problem) fail(400, 'bad_request', problem);
    if (d.groups.length >= 100) fail(409, 'conflict', 'at most 100 groups');
    return audited(d, 'group-create', String(body.name), () => {
      if (d.groups.some((g) => g.name === body.name)) fail(409, 'conflict', `group ${String(body.name)} already exists`);
      const group = { name: String(body.name), ...checked({ description: '', grants: [] }), updatedAt: iso(now), updatedBy: ME };
      d.groups.push(group);
      return { result: `${group.grants.length} grants`, response: { group } };
    });
  }
  const group = d.groups.find((g) => g.name === name) ?? fail(404, 'not_found', `unknown group: ${name}`);
  if (method === 'PUT') {
    return audited(d, 'group-update', group.name, () => {
      Object.assign(group, checked(group), { updatedAt: iso(now), updatedBy: ME });
      return { result: `${group.grants.length} grants`, response: { group } };
    });
  }
  if (method === 'DELETE') {
    return audited(d, 'group-delete', group.name, () => {
      d.groups = d.groups.filter((g) => g !== group);
      for (const u of d.users) u.groups = (u.groups ?? []).filter((g) => g !== group.name);
      return { result: 'deleted', response: { deleted: group.name } };
    });
  }
  return fail(404, 'not_found', `no route for ${method} /api/groups/${name ?? ''}`);
}

export function putPreferences(d: Demo, body: Body) {
  if (typeof body.dismissedUpdate === 'string') d.preferences = { ...d.preferences, dismissedUpdate: body.dismissedUpdate };
  if (body.refreshSeconds === undefined && body.dismissedUpdate !== undefined) return d.preferences;
  const refresh = body.refreshSeconds;
  if (!Number.isInteger(refresh) || (refresh !== 0 && ((refresh as number) < 5 || (refresh as number) > 600))) fail(400, 'bad_request', 'refreshSeconds must be 0 (off) or an integer from 5 to 600');
  d.preferences = { ...d.preferences, refreshSeconds: refresh as number };
  return d.preferences;
}

// The daily update check: the setting, with the demo's last result (a newer version than the one running).
export function updateCheck(d: Demo, now: number) {
  return { ...d.updateCheck, newer: d.updateCheck.enabled, result: d.updateCheck.enabled ? { checkedAt: new Date(now - 3_600_000).toISOString(), running: '0.11.0', latest: '0.13.0' } : null };
}
export function putUpdateCheck(d: Demo, body: Body, now: number) {
  if (typeof body.enabled !== 'boolean' || typeof body.alert !== 'boolean') fail(400, 'bad_request', 'enabled and alert must be true or false');
  if (body.alert && !body.enabled) fail(400, 'bad_request', 'the alert needs the daily check turned on');
  d.updateCheck = { enabled: body.enabled as boolean, alert: body.alert as boolean, updatedAt: new Date(now).toISOString(), updatedBy: ME };
  return updateCheck(d, now);
}

export function putSavingsSettings(d: Demo, body: Body, now: number) {
  const percent = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 90;
  if (!percent(body.compute) || !percent(body.databases)) fail(400, 'bad_request', 'compute and databases must be whole percentages from 0 to 90');
  return audited(d, 'savings-discounts', 'savings', () => {
    d.savings = { compute: body.compute as number, databases: body.databases as number, updatedAt: iso(now), updatedBy: ME };
    return { result: `compute ${d.savings.compute}%, databases ${d.savings.databases}%`, response: { settings: d.savings } };
  });
}

// --- Descriptions (manager 0.19.0) ---------------------------------------------------------------------------------------
// A text of at most 4,000 characters without control characters; \r\n kept as \n; empty after trimming clears.
function descriptionIn(body: Body): string {
  const text = typeof body.text === 'string' ? body.text.replace(/\r\n/g, '\n') : body.text;
  const problem = descriptionProblem(text);
  if (problem) fail(400, 'bad_request', problem);
  return (text as string).trim();
}
function writeDescription(d: Demo, holder: { description: DescriptionInfo | null }, target: string, text: string | null, now: number) {
  return audited(d, 'description', target, () => {
    holder.description = text ? { text, by: d.me.email, at: iso(now) } : null;
    return { result: text ? `set (${[...text].length} characters)` : 'cleared', response: { description: holder.description } };
  });
}
export function setWorkloadDescription(d: Demo, router: string, id: string, body: Body | null, now: number) {
  const w = workloadOf(d, router, id);
  return writeDescription(d, w, `${router}/${id}`, body ? descriptionIn(body) || null : null, now);
}
export function setRouterDescription(d: Demo, router: string, body: Body | null, now: number) {
  return writeDescription(d, routerOf(d, router), router, body ? descriptionIn(body) || null : null, now);
}

// --- Hibernation (router 0.32.0) -----------------------------------------------------------------------------------------

const hibernateIn = (body: Body, nullable: boolean): boolean | null => {
  const v = body.hibernate;
  if (typeof v === 'boolean' || (nullable && v === null)) return v;
  return fail(400, 'bad_request', nullable ? 'hibernate must be true, false or null' : 'hibernate must be true or false');
};

const joinIn = (body: Body): number | null => {
  const v = body.joinMinutes;
  return v === null || isJoinMinutes(v) ? v as number | null : fail(400, 'bad_request', JOIN_PROBLEM);
};
const joinText = (join: number | null, unset: string) => `joinMinutes ${join === null ? unset : join}`;
const endedIn = (body: Body): number | null => {
  const v = body.endedWindowDays;
  return v === null || isEndedDays(v) ? v as number | null : fail(400, 'bad_request', 'endedWindowDays: 0 to keep ended windows, or a whole number of days from 30 to 3650');
};

// The manager's defaults for every workload (administrators; the routers read them at their next check): what is not sent stays.
export function putWorkloadDefaults(d: Demo, body: Body, now: number) {
  if (body.hibernate === undefined && body.joinMinutes === undefined && body.endedWindowDays === undefined) fail(400, 'bad_request', 'hibernate, joinMinutes or endedWindowDays is required');
  const hibernate = body.hibernate === undefined ? undefined : hibernateIn(body, false) as boolean;
  const joinMinutes = body.joinMinutes === undefined ? undefined : joinIn(body);
  const endedWindowDays = body.endedWindowDays === undefined ? undefined : endedIn(body);
  return audited(d, 'settings', 'workloads', () => {
    const h = d.hibernation;
    d.hibernation = {
      hibernate: hibernate ?? h.hibernate, joinMinutes: joinMinutes === undefined ? h.joinMinutes : joinMinutes, endedWindowDays: endedWindowDays === undefined ? h.endedWindowDays : endedWindowDays,
      updatedAt: iso(now), updatedBy: ME,
    };
    const said = [
      ...(hibernate === undefined ? [] : [`hibernate ${hibernate ? 'on' : 'off'}`]), ...(joinMinutes === undefined ? [] : [joinText(joinMinutes, 'default')]),
      ...(endedWindowDays === undefined ? [] : [`endedWindowDays ${endedWindowDays ?? 'default'}`]),
    ];
    return { result: said.join(', '), response: { ...d.hibernation, note: 'routers apply it at their next check, within 5 minutes' } };
  });
}

// A router's own settings: what is not sent stays, and neither set leaves no record.
export function setRouterSettings(d: Demo, router: DemoRouter, body: Body, now: number) {
  // Settings at scale (router 0.37.0): its workloads' defaults.
  if (body.defaults !== undefined) {
    return audited(d, 'router-settings', router.name, () => {
      putRouterDefaults(d, router, body.defaults);
      router.settingsBy = ME;
      router.settingsAt = now;
      return { result: 'defaults', response: { level: 'router', settings: routerSettingsView(router) } };
    });
  }
  if (body.hibernate === undefined && body.joinMinutes === undefined) fail(400, 'bad_request', 'hibernate must be true, false or null, or joinMinutes given');
  const hibernate = body.hibernate === undefined ? undefined : hibernateIn(body, true);
  const joinMinutes = body.joinMinutes === undefined ? undefined : joinIn(body);
  return audited(d, 'router-settings', router.name, () => {
    if (!hasHibernation(router)) fail(409, 'conflict', 'upgrade the router to 0.32.0');
    if (joinMinutes !== undefined && !knowsRecurrences(router.version)) fail(400, 'bad_request', 'settings: unknown setting joinMinutes');
    if (hibernate !== undefined) router.hibernate = hibernate;
    if (joinMinutes !== undefined) router.joinMinutes = joinMinutes;
    const unset = router.hibernate === null && router.joinMinutes === null;
    router.settingsBy = unset ? null : ME;
    router.settingsAt = unset ? null : now;
    const said = [...(hibernate === undefined ? [] : [`hibernate ${hibernate === null ? 'inherit' : hibernate ? 'on' : 'off'}`]), ...(joinMinutes === undefined ? [] : [joinText(joinMinutes, 'inherit')])];
    return { result: said.join(', '), response: { level: 'router', settings: routerSettingsView(router) } };
  });
}

// A list of fallback types the API refuses, in its words for the workload's cloud (the API's fallbackTypesProblem).
function fallbackTypesProblem(types: unknown, cloud: string | undefined): string | null {
  const field = 'settings: fallbackInstanceTypes';
  if (cloud !== 'gcp') {
    const listed = Array.isArray(types) && types.length <= 5 && types.every((t) => typeof t === 'string' && /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/.test(t));
    return listed ? null : `${field}: must be a list of at most 5 EC2 instance types, such as t3a.medium`;
  }
  if (!Array.isArray(types) || types.length > 5) return `${field}: must be a list of at most 5 machine types, such as e2-medium`;
  const bad = types.find((t) => typeof t !== 'string' || !/^[a-z][a-z0-9]*(-[a-z0-9]+)+$/.test(t));
  if (bad !== undefined) return `${field}: ${JSON.stringify(bad)} is not a machine type name`;
  const twice = types.find((t, i) => types.indexOf(t) !== i);
  return twice === undefined ? null : `${field}: ${twice} is named twice`;
}

export function setWorkloadSettings(d: Demo, router: string, id: string, body: Body, now: number) {
  const w = workloadOf(d, router, id);
  if (body.joinMinutes !== undefined) fail(400, 'bad_request', 'settings: a workload\'s joinMinutes is on its schedule');
  // Settings at scale (router 0.37.0): its own settings and type; its fallback types (router 0.46.0; the demo's routers that
  // know the levels take them), checked as the API checks them, before anything is written.
  if (Object.keys(body).some((key) => key !== 'hibernate')) {
    return audited(d, 'workload-settings', `${router}/${id}`, () => {
      const { fallbackInstanceTypes: types, ...levels } = body;
      if (types !== undefined) {
        const problem = fallbackTypesProblem(types, w.cloud);
        if (problem) fail(400, 'bad_request', problem);
        if (!knowsLevels(d.routers.find((r) => r.name === router)!.version)) fail(409, 'conflict', `router ${router} is older than 0.46.0: upgrade it to change a workload's fallback types`);
        if (w.source === 'terraform') fail(409, 'conflict', `workload ${id} was written by Terraform: set fallback_instance_types in its workload module`);
      }
      if (Object.keys(levels).some((key) => key !== 'hibernate')) putWorkloadLevels(d, w, levels);
      if (types !== undefined) w.fallbackTypes = [...types as string[]];
      return { result: Object.keys(body).join(', '), response: { level: 'workload', settings: body } };
    });
  }
  if (body.joinMinutes !== undefined) fail(400, 'bad_request', 'settings: a workload\'s joinMinutes is on its schedule');
  const hibernate = hibernateIn(body, true);
  return audited(d, 'workload-settings', `${router}/${id}`, () => {
    if (!hasHibernation(d.routers.find((r) => r.name === router)!)) fail(409, 'conflict', 'upgrade the router to 0.32.0');
    if (w.source === 'terraform') fail(409, 'conflict', `workload ${id} was written by Terraform: set hibernate in its workload module`);
    w.hibernate = hibernate;
    return { result: `hibernate ${hibernate === null ? 'inherit' : hibernate ? 'on' : 'off'}`, response: { level: 'workload', settings: { hibernate }, hibernation: hibernationOf(d, w, now) } };
  });
}
