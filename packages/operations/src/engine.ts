// Operations engine (vision docs/specs/2026-10-05-onboarding-design.md, R4b): an operation is a list of steps run one at a
// time by the Step Functions workflow (`next` until done, waiting as asked), each step idempotent; `fail` releases what the
// operation holds. Steps act in the target account and region through `target` (DmtCommandRole).
import { GoogleError, tagTargets, type TagTarget, type Tags } from '@dormeto/google';
import { FORCE_AND_FALLBACKS_ROUTER, cloudOf, googlePath, googleServicePath, googleUpgrade, installCommand, isAccount, isRegion, routerTooOld, tooOldText, type GooglePinFile, type GoogleUpgradeAnswer } from '@dormeto/fleet/clouds';
import { googlePin as releasedGooglePin } from '@dormeto/fleet/google-pin';
import { GOOGLE_CALL_MS } from '@dormeto/fleet/router-call';
import { RESOURCE_KIND_TEXT, STANDALONE_ROUTER, STANDALONE_ROUTERS } from '@dormeto/fleet/idle-signals';
import { exclusionCriterion, isStandalone, matches, restatus, type AnyCandidate, type Candidate, type DiscoveryStore, type Exclusion, type StandaloneCandidate, GOOGLE_RESOURCE_PATH, notListed, standaloneOnboardRefusal } from '@dormeto/discovery';
import { fill, type Blueprint } from './blueprint.js';
import { INSTALL_STEPS, RetryLater, TRANSIENT, UNINSTALL_STEPS, type InstallStep, type StepResult, type UninstallStep, type createInstaller } from './installer.js';
import type { LeftBackend, OffboardResult, Operation, Records, WorkflowType } from './records.js';
import { ClusterAccessDenied, ensureClusterAccess, removeClusterAccess, type EksPort } from './cluster-access.js';
import { KubeProxyAccessDenied, ensureKubernetesProxies, proxiesOf, removeKubernetesProxies, unrecordedKubernetesProxies, type KubeProxyPorts, type ProxyRecord } from './kube-proxies.js';

const MINUTE = 60_000;
// An operation lasts at most its slot waits (SLOT_WAIT_MAX) and the steps after them: the workflow's timeout is 25 hours
// (an execution timeout is never caught: the operation would stay running).
const ACTIVE_TTL = 25 * 60 * MINUTE;
const LOCK_LEASE = 60 * MINUTE;
const BUSY_MAX = 30 * MINUTE;
// A step pending longer than this (a resource never settling) fails instead of looping until the workflow timeout.
const PENDING_MAX = 30 * MINUTE;
const SLOTS = 3;
// At most this many operations work at once across the organization (scale design §6); one waiting for the slot of its
// account and region gives its place back meanwhile.
const ORG_SLOT = 'ORG';
const ORG_SLOTS = 50;
const slotMax = (key: string) => (key === ORG_SLOT ? ORG_SLOTS : SLOTS);
// Waiting for a slot lasts as long as it takes (the holders of dead operations expire), polling less often: 10 s to 60 s,
// up to 24 hours after the operation started (about 13,000 workflow events of the 25,000 an execution can hold).
const slotWait = (attempts: number) => Math.min(60, 10 * 2 ** Math.max(0, attempts - 1));
const SLOT_WAIT_MAX = 24 * 60 * MINUTE;
// Retries of a step on a transient error (TRANSIENT) or RetryLater; its waits (a wait outcome) never count.
const RETRY_MAX = 30;
// The router version whose controller reports one workload (vision refusals design §2).
const REPORT_SINCE = '0.37.0';
// x.y.z at least the floor; a version not of that form (or none) is not.
const atLeast = (version: string | undefined, floor: string) => {
  const parts = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '')?.slice(1).map(Number);
  if (!parts) return false;
  const min = floor.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (parts[i] !== min[i]) return parts[i]! > min[i]!;
  return true;
};
const WAKE_GRACE = 2 * MINUTE;

export interface RouterRef {
  name: string;
  account: string; // the AWS account, or a Google Cloud router's project
  region: string;
  controller: string; // function ARNs; a Google Cloud router's controller URL, which serves the onboarder's actions too
  onboarder?: string;
  source: 'terraform' | 'manager';
  version?: string;
  build?: string;
  uninstalling?: boolean;
  cloud?: 'gcp'; // a Google Cloud router, installed by the CLI and called through `EngineDeps.google`
}

export interface TargetAccess {
  // The EKS clusters of the account and region (Kubernetes workloads, R10.5): their access entries.
  eks: EksPort;
  // The Kubernetes proxies of the clusters whose endpoint is private (R10.6).
  kubeProxies: KubeProxyPorts;
  installer(options: Parameters<typeof createInstaller>[1]): ReturnType<typeof createInstaller>;
  invoke(functionArn: string, payload: Record<string, unknown>): Promise<any>;
}

export interface EngineDeps {
  records: Records;
  discovery?: Pick<DiscoveryStore, 'getCandidate' | 'replaceCandidates' | 'accountCandidates' | 'getInventory' | 'getExclusion' | 'updateExclusion' | 'deleteExclusion'
    | 'getConnection' | 'putConnection' | 'deleteConnection' | 'getAccountScan'>;
  routers(): Promise<RouterRef[]>;
  target(account: string, region: string): Promise<TargetAccess>;
  bundle(): Promise<{ blueprint: Blueprint; zip: Uint8Array; codeSha256: string }>;
  // managerBus: the manager's event bus, where the routers send their state (scale design §3).
  // commandRole: the command role's name without its path; the forwarder ignores the manager's own calls (routers 0.23.0).
  // ipListsCatalog and ipListsBucket: the manager's IP lists (R6b), read by its routers (router 0.24.0).
  // discoveryRole: the discovery role's name (DmtDiscoveryRole by default), given the view policy in the clusters.
  // version: the manager's own (VERSION), named in the organization access to apply; unknown without it.
  // routerVersion: the router version the manager installs (ROUTER_VERSION), in the CLI command a Google Cloud router needs.
  settings: { env: string; version?: string; routerVersion?: string; principals: string[]; discoveryRole?: string; routerSettings: { checkSchedule: string; ipLists: string; ipListsCatalog: string; ipListsBucket: string; noWakeRules: string; metrics: string; managerBus: string; commandRole: string } };
  // Google Cloud: a router's controller (`invoke`, refusals thrown with their `code`) and the tag bindings, both through the
  // connection's Google instance; absent where the manager has no Google Cloud wiring.
  google?: { invoke(router: RouterRef, payload: Record<string, unknown>, options: { timeoutMs: number }): Promise<any>; tags: Tags };
  // The Google Cloud router image of the manager's release, which an upgrade sends (the fleet's google-router.json when none:
  // the tests give theirs).
  googlePin?: GooglePinFile;
  start(op: Operation): Promise<string>; // starts the workflow execution, returns its ARN
  now?: () => number;
  newId?: () => string;
  log: { info(event: string, data?: object): void; warn(event: string, data?: object): void; error(event: string, data?: object): void };
}

// Another operation runs on the same target.
export class Conflict extends Error {
  override name = 'Conflict';
  constructor(readonly operationId: string) {
    super(`another operation is running on this target: ${operationId}`);
  }
}

// A lock or slot is held by another operation: the step waits.
class Busy extends Error {}
class SlotBusy extends Busy {}

// wait with changed: this run changed something and the step comes back after `seconds` (recorded as done in the end).
type Outcome = StepResult | { status: 'wait'; seconds: number; detail?: string; changed?: boolean };

const installSteps = INSTALL_STEPS.map((s) => `install ${s}`);
const uninstallSteps = UNINSTALL_STEPS.map((s) => `uninstall ${s}`);
// The router's access to the EKS clusters of its account and region, the proxies of those whose endpoint is private
// (R10.6), and its check of each (Kubernetes workloads, R10.5).
const clusterSteps = ['access entries', 'kubernetes proxies', 'check clusters'];
// EKS honours a new access entry within seconds: until then the cluster does not know the router's role.
const ENTRY_PROPAGATION_MS = 120_000;
const PLANS: Record<WorkflowType, string[]> = {
  'install-router': ['find router', 'lock router', ...installSteps, 'register router', ...clusterSteps, 'verify router'],
  'upgrade-router': ['find router', 'lock router', ...installSteps, 'register router', ...clusterSteps, 'verify router'],
  'uninstall-router': ['find router', 'lock router', 'mark uninstalling', 'check empty', 'remove access entries', 'remove kubernetes proxies', ...uninstallSteps, 'unregister router'],
  // The slot before the load balancer's lock: an operation waiting for a slot holds no lock others wait for.
  onboard: ['find router', 'lock router', ...installSteps, 'register router', ...clusterSteps, 'slot', 'lock load balancer', 'preview', 'onboard', 'verify', 'candidate'],
  // Paused first (that wakes an asleep workload): no nap starts or commits while the instrumentation goes. Forced (its input's
  // `force: true`), a workload that is down is not woken: no pause, no wait, and the router leaves its backends down.
  offboard: ['locate', 'slot', 'lock load balancer', 'pause', 'wait awake', 'offboard', 'candidate'],
  // Exclusions (scale design §6): the API answers at once; their workloads are paused or resumed here, in batches.
  exclude: ['pause workloads'],
  'lift-exclusion': ['resume workloads'],
  // Event-driven discovery refresh (packaging design §5): one per account at a time; the rules before the role on removal.
  'connect-account': ['forwarder role', 'forwarder rules', 'connected'],
  'disconnect-account': ['remove forwarder rules', 'remove forwarder role', 'disconnected'],
  // Again, after the customer applied the manifest or switched a cluster to access entries.
  'cluster-access': ['find router', ...clusterSteps],
};
// A Google Cloud operation's own plan (Google Cloud manager design §8), chosen at its creation from its target's account:
// the CLI installs the router, the manager binds the tag `dormeto/managed` to what the preview names before the router's
// onboarding, and removes it from what the router's status names after its offboarding.
const GOOGLE_PLANS: Partial<Record<WorkflowType, string[]>> = {
  onboard: ['find router', 'slot', 'lock load balancer', 'preview', 'tag', 'onboard', 'verify', 'candidate'],
  offboard: ['locate', 'slot', 'lock load balancer', 'pause', 'wait awake', 'offboard', 'untag', 'candidate'],
  // The router upgrades itself (router upgrade design 2026-12-06 §6.2): the manager sends its `upgrade` action and follows it.
  'upgrade-router': ['find router', 'lock router', 'upgrade', 'verify router'],
};
const onGoogle = (target: Record<string, string>) => cloudOf(target.account ?? '') === 'gcp';
const planOf = (type: WorkflowType, target: Record<string, string>) => (onGoogle(target) ? GOOGLE_PLANS[type] : undefined) ?? PLANS[type];
// A Google Cloud router's calls (§6.2, §8): its controller serves the onboarder's three too, each within 300 s (the
// operations function runs 360 s), the others within GOOGLE_CALL_MS, 10 s (a cold Cloud Run start).
const GOOGLE_ONBOARDER_ACTIONS = new Set(['preview', 'onboard', 'offboard']);
const GOOGLE_ONBOARDER_MS = 300_000;
// A Google Cloud router's upgrade of itself: its request reads Dormeto's registry before it answers (60 s); its last upgrade
// is then read every 10 s for up to 16 minutes: the router reads one failed 15 minutes after its start, so the end the
// manager records is the router's own.
const GOOGLE_UPGRADE_REQUEST_MS = 60_000;
const UPGRADE_READ_S = 10;
const UPGRADE_MAX = 16 * MINUTE;
// The router's reason for refusing an upgrade while another runs (router gcp/src/upgrade.mjs).
const UPGRADE_RUNNING = 'upgrade-running';
// A project number: Resource Manager's `projects/<number>`, which the tag bindings' parents name.
const PROJECT_NUMBER = /^\d{1,20}$/;
const labelsOf = (targets: TagTarget[]) => targets.map((t) => t.label).join(', ');
// A zone (`europe-west2-b`) rather than a region: a managed instance group there is a zonal one.
const ZONE = /-[a-z]$/;
// Router calls per step of an exclusion: the step runs again until every workload is done.
const EXCLUSION_BATCH = 25;
const EXCLUDED = 'excluded: ';
type Pause = NonNullable<Exclusion['paused']>[number];
const pauseKey = (p: Pause) => `${p.router} ${p.account ?? ''} ${p.region ?? ''} ${p.workloadId}`;
// The pauses recorded, and those added once each.
const withPauses = (recorded: Pause[] = [], added: Pause[]) => {
  const seen = new Set(recorded.map(pauseKey));
  return [...recorded, ...added.filter((p) => !seen.has(pauseKey(p)) && Boolean(seen.add(pauseKey(p))))];
};

const iso = (ms: number) => new Date(ms).toISOString();

// A forced offboarding (router README, "A forced offboarding"; Google Cloud's `force`): the operation's input has `force: true`, the
// boolean. A workload the locate found down is not woken (no pause, no wait): the router takes it as it is and leaves its backends
// down. One found awake is offboarded as without it, paused first.
const forceOf = (op: Operation) => (op.input.force === true ? { force: true } : {});
const forcedDown = (op: Operation) => op.input.force === true && typeof op.context.state === 'string' && op.context.state !== 'AWAKE';
const notWoken = (op: Operation) => `forced: it is ${op.context.state} and is not woken`;
// What an AWS router from before the forced offboarding answers a workload that is down, with or without `force`.
const UNFORCED = /^cannot offboard .+: it is [A-Z]+, wake it first$/;
// What a wake that does not come is told, after the Google Cloud router's words for its own (gcp/src/onboarding.mjs's awaken).
const FORCE_ADVICE = 'fix that and try again, or offboard with force, which leaves its backends down';
// A backend the Google Cloud router left down, from its configuration, as its status names it (gcp/src/actions.mjs's kinds). A GKE
// workload's is `k8s` in both; the manager offboards none (its locate refuses them).
const GOOGLE_KINDS: Record<string, string> = { vm: 'instance', mig: 'asg', cloudsql: 'cloudsql-instance' };
const GOOGLE_LEFT: Record<string, string> = { instance: 'VM', asg: 'managed instance group', 'cloudsql-instance': 'Cloud SQL instance' };
function googleLeft(backend: Record<string, unknown>): LeftBackend {
  const kind = GOOGLE_KINDS[String(backend.kind)] ?? String(backend.kind);
  return { kind, ...(typeof backend.name === 'string' ? { id: backend.name } : {}), ...(typeof backend.location === 'string' ? { location: backend.location } : {}) };
}
const googleLeftText = (b: LeftBackend) => `${GOOGLE_LEFT[b.kind] ?? b.kind} ${b.location ? `${b.location}/` : ''}${b.id ?? ''}`;
// The workload's backends at the locate of a forced offboarding, as the router's status names them: kept for a step that has no
// answer to say what was left down (alreadyOffboarded). AWS's status reads their state; Google Cloud's names them only.
type LocatedBackend = { kind: string; id: string; location?: string; status?: string };
function locatedBackends(op: Operation, backends: unknown): void {
  if (op.input.force !== true || !Array.isArray(backends)) return;
  op.context.backends = backends.filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object' && typeof b.kind === 'string' && typeof b.id === 'string')
    .map((b): LocatedBackend => ({ kind: b.kind as string, id: b.id as string, ...(typeof b.location === 'string' ? { location: b.location } : {}), ...(typeof b.status === 'string' ? { status: b.status } : {}) }));
}
const locatedText = (b: LocatedBackend, google: boolean) => `${google ? googleLeftText(b) : `${KIND_TEXT[b.kind] ?? b.kind} ${b.kind === 'ecs' ? b.id.split(':service/').at(-1) : b.id}`}${b.status ? ` (${b.status})` : ''}`;
// A forced offboarding of a workload that was down, whose step finds the router without it: an earlier attempt of the step
// offboarded it and its answer never arrived (the workflow ran the function again, the invoke failed once the function had run,
// the operation could not be saved), or someone else did since the locate. Nothing answers what was left down then, and the
// operation must not look as if nothing was: one sentence, the result's and the step's, says where it is.
function alreadyOffboarded(op: Operation): string {
  const google = onGoogle(op.target);
  const backends = ((op.context.backends ?? []) as LocatedBackend[]).map((b) => locatedText(b, google));
  const sentence = `router ${op.target.router} had already offboarded ${op.target.workloadId} when this step asked (an earlier attempt of this step whose answer was lost, or someone else since the locate), `
    + `so what it left down was not answered again: the router's log line Offboarded names it; at the locate it was ${op.context.state}${backends.length ? `, its backends: ${backends.join(', ')}` : ''}`;
  op.result = { notGivenBack: [sentence] };
  return sentence;
}
// The offboarding's pause (reason `offboarding`: the operation's pause step asks it, and an AWS router writes its own, which also
// holds the scheduled wakes, before it answers) stays when the operation fails after it: nothing lifts it, and a failed step
// says so, on the word of the router's status, in the words of a pause (never napped until resumed).
const PAUSED_STEPS = ['pause', 'wait awake', 'offboard'];
const pausedText = (pause: { keepAsleep?: unknown }) => `the workload stays paused (reason offboarding): never napped${pause.keepAsleep === true ? ' and its scheduled wakes held' : ''} until it is resumed or offboarded again`;

// What the router's offboarding answers besides its steps is kept on the operation (`result`: `left`, `notGivenBack`, `fallbacks`,
// each as answered, absent when not) and said after the steps it did. AWS's `notGivenBack` has a sentence for each backend left
// down, naming it; Google Cloud's names what the router could not give back, its `left` the backends by their configuration.
function offboarded(op: Operation, answer: { steps?: { name: string; status: string }[]; left?: unknown; notGivenBack?: unknown; fallbacks?: unknown } | null | undefined): string {
  const google = onGoogle(op.target);
  const listed = <T>(value: unknown, keep: (x: unknown) => x is T): T[] | undefined => (Array.isArray(value) ? value.filter(keep) : undefined);
  const isObject = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
  const isText = (x: unknown): x is string => typeof x === 'string';
  const isFallback = (x: unknown): x is NonNullable<OffboardResult['fallbacks']>[number] => isObject(x) && isText(x.instance) && isText(x.from) && isText(x.to);
  const backends = listed(answer?.left, isObject);
  const left = backends && (google ? backends.map(googleLeft) : backends as LeftBackend[]);
  const notGivenBack = listed(answer?.notGivenBack, isText);
  const fallbacks = listed(answer?.fallbacks, isFallback);
  const result: OffboardResult = { ...(left ? { left } : {}), ...(notGivenBack?.length ? { notGivenBack } : {}), ...(fallbacks?.length ? { fallbacks } : {}) };
  // AWS's router that no longer has the workload answers its steps, none done, and no `left`: offboarded already.
  if (!google && forcedDown(op) && !left && !(answer?.steps ?? []).some((x) => x.status === 'done')) return alreadyOffboarded(op);
  if (Object.keys(result).length) op.result = result;
  const down = google ? (left ?? []).map(googleLeftText) : notGivenBack?.length ? notGivenBack : (left ?? []).map((b) => `${b.kind} ${b.id ?? ''}`.trim());
  return [
    (answer?.steps ?? []).filter((x) => x.status === 'done').map((x) => x.name).join(', '),
    ...(down.length ? [`left down: ${down.join(google ? ', ' : '; ')}`] : []),
    ...(google && notGivenBack?.length ? [`not given back: ${notGivenBack.join('; ')}`] : []),
    ...(fallbacks?.length ? [`on a fallback type: ${fallbacks.map((f) => `${f.instance} on ${f.to}, its own is ${f.from}`).join(', ')}`] : []),
  ].filter(Boolean).join('; ');
}

// The first router that onboards a standalone resource (plan 1's handover: "Not released yet: router 0.42.0").
const STANDALONE_SINCE = STANDALONE_ROUTER;
const STANDALONE_SINCE_GCP = STANDALONE_ROUTERS.gcp;
// How long a standalone onboarding's verification waits for its resource among the workload's backends.
const VERIFY_RESOURCE_MS = 3 * 60_000;
// The router's labels of a backend (router lambda/src/lib/onboarding.mjs KIND_TEXT).
const KIND_TEXT = RESOURCE_KIND_TEXT;
// Lambda releases a deleted proxy's network interfaces in minutes: the removal looks again every 30 seconds.
const RELEASE_WAIT_S = 30;
// The operations that go on without the proxies where the command role refuses them (an onboarding fails if its cluster
// needs one).
const ORGANIZATION_ACCESS_STEPS = new Set<WorkflowType>(['install-router', 'upgrade-router', 'cluster-access', 'onboard']);
const loadBalancerOfRule = (ruleArn: string) => ruleArn.replace(':listener-rule/app/', ':loadbalancer/app/').split('/').slice(0, 4).join('/');

// A Google Cloud onboarding's target (§8): the candidate's project, backend service and URL map (paths), the router the API
// chose (its name and region) and the project's number, which the tag bindings name. The slot is the project's and the
// router's region, the claim the backend service's.

// A Google Cloud standalone candidate's target (plan 5): its resource, the router chosen and the project's number, which the tag
// bindings name; the claim its path. The safety net of plan 5's ruling: only a resource the last scan listed as eligible, since
// the router cannot see a backend service that uses it.
function googleStandaloneTarget(c: StandaloneCandidate, input: Record<string, unknown>): { target: Record<string, string>; activeKey: string } {
  // Ineligible, onboarded, or no longer pending in scope (final review I3): the API's rule.
  const refusal = standaloneOnboardRefusal(c);
  if (refusal) throw new Error(refusal);
  if (typeof input.router !== 'string' || !input.router) throw new Error(`bad router: ${input.router}`);
  if (!isRegion('gcp', input.region)) throw new Error(`bad router region: ${input.region}`);
  if (typeof input.projectNumber !== 'string' || !PROJECT_NUMBER.test(input.projectNumber)) throw new Error(`bad project number: ${input.projectNumber}`);
  return { target: { account: c.account, region: input.region, router: input.router, resource: c.id, projectNumber: input.projectNumber }, activeKey: `RES#${c.id}` };
}

function googleOnboardTarget(c: Candidate, input: Record<string, unknown>): { target: Record<string, string>; activeKey: string } {
  if (!googlePath(c.backendService) || !googlePath(c.urlMap)) throw new Error(`candidate ${c.id} names no backend service and URL map`);
  if (typeof input.router !== 'string' || !input.router) throw new Error(`bad router: ${input.router}`);
  if (!isRegion('gcp', input.region)) throw new Error(`bad router region: ${input.region}`);
  if (typeof input.projectNumber !== 'string' || !PROJECT_NUMBER.test(input.projectNumber)) throw new Error(`bad project number: ${input.projectNumber}`);
  return {
    target: { account: c.account, region: input.region, router: input.router, backendService: c.backendService!, urlMap: c.urlMap!, projectNumber: input.projectNumber },
    activeKey: `TG#${c.backendService}`,
  };
}

export function createEngine(deps: EngineDeps) {
  const { records } = deps;
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => crypto.randomUUID());
  // Installed routers are named dmtr-<env>: DmtCommandRole and DmtRouterBoundary are scoped to that namespace.
  const routerName = `dmtr-${deps.settings.env}`;

  const notConfigured = (err: unknown) => /^workload not configured/.test((err as Error).message ?? '');
  const google = () => {
    if (!deps.google) throw new Error('this manager has no Google Cloud wiring');
    return deps.google;
  };
  const googleCall = (router: RouterRef, payload: Record<string, unknown>) =>
    google().invoke(router, payload, {
      timeoutMs: GOOGLE_ONBOARDER_ACTIONS.has(String(payload.action)) ? GOOGLE_ONBOARDER_MS : payload.action === 'upgrade' && payload.op !== 'get' ? GOOGLE_UPGRADE_REQUEST_MS : GOOGLE_CALL_MS,
    });
  const callRouter = async (router: RouterRef, payload: Record<string, unknown>) => (router.cloud === 'gcp' ? googleCall(router, payload)
    : (await deps.target(router.account, router.region)).invoke(router.controller, payload));
  // A Google Cloud router an exclusion's step passes over for the rest of its run (Google Cloud manager design §8): one
  // too old to be called (below 0.40.0), or one that failed at the router's level (any error but its "no such workload",
  // `not_found`: a refusal of the manager's, an unreachable controller, a timeout). Its error is said for what it was asked.
  const routerKey = (r: RouterRef) => `${r.account}#${r.region}`;
  const tooOld = (r: RouterRef) => (r.cloud === 'gcp' && routerTooOld(r.version ?? '') ? tooOldText(r.version ?? '', r.account, r.region, deps.settings.routerVersion) : undefined);
  const passedOver = (down: Map<string, string>, r: RouterRef | undefined) => (r?.cloud === 'gcp' ? down.get(routerKey(r)) ?? tooOld(r) : undefined);
  const routerFailed = (down: Map<string, string>, r: RouterRef | undefined, err: unknown) => {
    if (r?.cloud === 'gcp' && (err as { code?: unknown }).code !== 'not_found') down.set(routerKey(r), (err as Error).message);
  };

  // The managed workloads an exclusion matches: the candidates of its account (and the workload it was created from, in
  // the routers of its target group's account and region), each with the routers of its account and region. A Google
  // Cloud project's, with the backend service's path, in every router of the project: a global load balancer's workload
  // is on the router it was onboarded on, whatever its region.
  async function excludedWorkloads(e: Exclusion, hint?: { workloadId: string }) {
    const d = deps.discovery!;
    const inventory = (await d.getInventory()) ?? { accounts: [], ous: {} };
    const criterion = exclusionCriterion(e);
    const all = await deps.routers();
    const onProject = cloudOf(e.target.account) === 'gcp';
    const routersOf = (account: string, region: string | undefined) => all.filter((r) => (onProject ? r.cloud === 'gcp' : r.region === region) && r.account === account);
    const wanted = new Map<string, { workloadId: string; targetGroupArn?: string; backendService?: string; routers: RouterRef[] }>();
    for (const c of await d.accountCandidates(e.target.account)) {
      const account = inventory.accounts.find((a) => a.id === c.account) ?? { id: c.account, name: c.accountName, ouPath: c.ouPath, tags: {} };
      if (!c.workloadId || c.goneAt || !matches(criterion, account, c, inventory)) continue;
      // A standalone workload's pause is the whole workload's: no target group (its resource names it).
      wanted.set(`${c.workloadId} ${isStandalone(c) ? c.resourceArn : c.targetGroupArn ?? c.backendService}`, {
        workloadId: c.workloadId, ...(c.targetGroupArn ? { targetGroupArn: c.targetGroupArn } : {}), ...(onProject && c.backendService ? { backendService: c.backendService } : {}),
        routers: routersOf(c.account, c.region),
      });
    }
    const hinted = hint && `${hint.workloadId} ${e.target.arn ?? e.target.path}`;
    if (hint && hinted && !wanted.has(hinted)) {
      wanted.set(hinted, {
        workloadId: hint.workloadId, ...(e.target.arn ? { targetGroupArn: e.target.arn } : {}), ...(e.target.path ? { backendService: e.target.path } : {}),
        routers: routersOf(e.target.account, e.target.region),
      });
    }
    return [...wanted.entries()].map(([key, w]) => ({ key, ...w }));
  }

  // Pause the workloads of an exclusion, a batch per run of the step. Each pause is recorded with the exclusion before its
  // router is called (a lift resumes whatever is recorded; resuming a pause never made changes nothing), and the records
  // of the pauses not made are removed after the calls: a batch run again records each pause once.
  async function pauseExcluded(op: Operation): Promise<Outcome> {
    const d = deps.discovery!;
    const e = await d.getExclusion(String(op.target.exclusionId));
    if (!e || e.liftedAt) return { status: 'done', detail: 'lifted since' };
    const wanted = await excludedWorkloads(e, op.input.hint as { workloadId: string } | undefined);
    const handled = new Set((op.context.handled as string[] | undefined) ?? []);
    const unpaused = [...((op.context.unpaused as string[] | undefined) ?? [])];
    const batch = wanted.filter((w) => !handled.has(w.key)).slice(0, EXCLUSION_BATCH);
    const pauseOf = (router: RouterRef, workloadId: string): Pause => ({ router: router.name, account: router.account, region: router.region, workloadId });
    const tried = batch.flatMap((w) => w.routers.filter((router) => !tooOld(router)).map((router) => pauseOf(router, w.workloadId)));
    if (tried.length) await d.updateExclusion(e.id, (x) => ({ ...x, paused: withPauses(x.paused, tried) }));
    const made = new Set<string>();
    const down = new Map<string, string>();
    for (const w of batch) {
      let outcome: string | null = `${w.workloadId}: no registered router manages it`;
      // A Google Cloud workload is asked of the next router when one can't be asked; their errors are said only when no
      // router paused it.
      const unasked: string[] = [];
      for (const router of w.routers) {
        const over = passedOver(down, router);
        if (over) {
          unasked.push(`${w.workloadId} (${router.name}): ${over}`);
          continue;
        }
        try {
          // A Google Cloud router takes the backend service instead of a target group (router gcp/src/actions.mjs's pause).
          await callRouter(router, {
            action: 'pause', workloadId: w.workloadId, ...(w.targetGroupArn ? { targetGroupArn: w.targetGroupArn } : {}), ...(w.backendService ? { backendService: w.backendService } : {}),
            by: op.by, reason: `${EXCLUDED}${e.reason}`,
            ...(e.expiresAt ? { until: e.expiresAt } : {}), exclusionId: e.id,
          });
          made.add(pauseKey(pauseOf(router, w.workloadId)));
          outcome = null;
          break;
        } catch (err) {
          if (notConfigured(err)) continue;
          if (router.cloud === 'gcp') {
            routerFailed(down, router, err);
            if (down.has(routerKey(router))) unasked.push(`${w.workloadId} (${router.name}): ${(err as Error).message}`);
            continue;
          }
          outcome = `${w.workloadId} (${router.name}): ${(err as Error).message}`;
          break;
        }
      }
      if (outcome) unpaused.push(...(unasked.length ? unasked : [outcome]));
    }
    const notMade = new Set(tried.map(pauseKey).filter((k) => !made.has(k)));
    let after: Exclusion | null = e;
    if (notMade.size) after = await d.updateExclusion(e.id, (x) => ({ ...x, paused: (x.paused ?? []).filter((p) => !notMade.has(pauseKey(p))) }));
    else if (tried.length) after = await d.getExclusion(e.id);
    for (const w of batch) handled.add(w.key);
    op.context.handled = [...handled];
    op.context.unpaused = unpaused;
    if (wanted.some((w) => !handled.has(w.key))) return { status: 'wait', seconds: 0, detail: `${handled.size} of ${wanted.length}` };
    return { status: 'done', detail: [`paused ${after?.paused?.length ?? 0}`, ...unpaused.map((u) => `not paused ${u}`)].join('; ') };
  }

  // Resume what an exclusion paused, a batch per run; what cannot be resumed stays with the exclusion (lifting), for a
  // later lift; the exclusion goes once everything is resumed. A workload its router no longer knows (offboarded since)
  // has nothing left to resume.
  async function resumeExcluded(op: Operation): Promise<Outcome> {
    const d = deps.discovery!;
    const id = String(op.target.exclusionId);
    let e = await d.getExclusion(id);
    if (!e) return { status: 'done', detail: 'nothing to resume' };
    // Marked lifted here too: the API marks it once this operation is started, and may not get to.
    if (!e.liftedAt) e = (await d.updateExclusion(id, (x) => ({ ...x, liftedAt: x.liftedAt ?? op.createdAt }))) ?? e;
    const handled = new Set((op.context.handled as string[] | undefined) ?? []);
    const errors = [...((op.context.errors as string[] | undefined) ?? [])];
    const batch = (e.paused ?? []).filter((p) => !handled.has(pauseKey(p))).slice(0, EXCLUSION_BATCH);
    const all = await deps.routers();
    const resumed = new Set<string>();
    // A Google Cloud router that failed is not called again in this run: its pauses stay, with its error.
    const down = new Map<string, string>();
    for (const p of batch) {
      const router = all.find((r) => r.name === p.router && (!p.account || r.account === p.account) && (!p.region || r.region === p.region));
      const over = passedOver(down, router);
      if (over) {
        errors.push(`${p.router}/${p.workloadId}: ${over}`);
        continue;
      }
      try {
        if (!router) throw new Error(`router ${p.router} is no longer registered`);
        await callRouter(router, { action: 'resume', workloadId: p.workloadId, by: op.by, exclusionId: id });
        resumed.add(pauseKey(p));
      } catch (err) {
        if (notConfigured(err)) resumed.add(pauseKey(p));
        else {
          routerFailed(down, router, err);
          errors.push(`${p.router}/${p.workloadId}: ${(err as Error).message}`);
        }
      }
    }
    for (const p of batch) handled.add(pauseKey(p));
    const after = resumed.size ? await d.updateExclusion(id, (x) => ({ ...x, paused: (x.paused ?? []).filter((p) => !resumed.has(pauseKey(p))) })) : e;
    op.context.handled = [...handled];
    op.context.errors = errors;
    const left = (after?.paused ?? []).filter((p) => !handled.has(pauseKey(p)));
    if (left.length) return { status: 'wait', seconds: 0, detail: `${left.length} to resume` };
    if (after?.paused?.length) return { status: 'done', detail: `not resumed: ${errors.join('; ')} (lift again to retry)` };
    await d.deleteExclusion(id);
    return { status: 'done', detail: 'every workload resumed' };
  }

  // The onboarder derives the workload id from the target group (routers 0.20.0 and later); the name is for people. Both
  // are kept in the operation for the next steps.
  // The candidate's Kubernetes workload (its cluster, owner and switch), null for any other backend; kept in the operation.
  async function kubernetesOf(op: Operation): Promise<{ cluster: string; namespace: string } | null> {
    if (op.type !== 'onboard') return null;
    if (op.context.kubernetes === undefined) {
      const backend = (await deps.discovery?.getCandidate(String(op.input.candidateId)))?.backend as { kind?: string; kubernetes?: unknown } | null | undefined;
      op.context.kubernetes = backend?.kind === 'k8s' ? backend.kubernetes ?? null : null;
    }
    return op.context.kubernetes as { cluster: string; namespace: string } | null;
  }

  async function previewOf(op: Operation) {
    if (onGoogle(op.target)) return googlePreviewOf(op);
    if (op.target.resourceArn) return standalonePreviewOf(op);
    const kubernetes = await kubernetesOf(op);
    const preview = await invokeRouter(op, 'onboarder', {
      action: 'preview', targetGroupArn: op.target.targetGroupArn, ...(op.input.name ? { name: op.input.name } : {}), settings: op.input.settings ?? {}, databases: op.input.databases ?? [], ...(op.input.tags ? { tags: op.input.tags } : {}),
      ...(kubernetes ? { kubernetes } : {}),
    });
    if (!preview?.workloadId) throw new Error(`router ${(await routerOf(op))?.name ?? ''} is older than 0.20.0: upgrade it to onboard`);
    // A router before 0.30.0 ignores the tags: its preview does not echo them, so refuse rather than onboard without.
    const wanted = op.input.tags && typeof op.input.tags === 'object' ? Object.keys(op.input.tags).length : 0;
    if (wanted > 0 && !preview.tags) throw new Error(`router ${(await routerOf(op))?.name ?? ''} is older than 0.30.0: upgrade it to onboard with tags`);
    op.context.workloadId = preview.workloadId;
    op.context.name = preview.name;
    return preview as { ok: boolean; problems?: string[]; workloadId: string; name: string };
  }

  // --- A standalone resource (vision standalone workloads design §5, §6; the router's onboarder, plan 1's handover) --------

  // The onboarder's payload: the resource in place of the target group; the router derives the workload id from it.
  const standalonePayload = (op: Operation) => ({
    resourceArn: op.target.resourceArn, ...(op.input.name ? { name: op.input.name } : {}), settings: op.input.settings ?? {}, databases: op.input.databases ?? [],
    ...(op.input.tags ? { tags: op.input.tags } : {}),
  });

  async function standalonePreviewOf(op: Operation) {
    const preview = await invokeRouter(op, 'onboarder', { action: 'preview', ...standalonePayload(op) });
    // A router before standalone workloads takes the payload for a target group's and answers no kind.
    if (preview?.kind !== 'standalone') throw new Error(`router ${(await routerOf(op))?.name ?? ''} is older than ${STANDALONE_SINCE}: upgrade it to onboard a standalone resource`);
    op.context.workloadId = preview.workloadId;
    op.context.name = preview.name;
    return preview as { ok: boolean; problems?: string[]; workloadId: string; name: string };
  }

  // The workload AWAKE with its resource among its backends (the router's status; no route). The router finds an ECS service
  // by its tag through the Resource Groups Tagging API, which lists a tag added seconds ago only later: the step waits for
  // the resource, a poll each 15 s, for 3 minutes before failing (the workload stays onboarded: the error says so).
  async function standaloneVerify(op: Operation): Promise<Outcome> {
    const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.context.workloadId });
    const name = String(op.context.name ?? op.context.workloadId);
    if (status?.state === 'FAILED') throw new Error(`${name} FAILED`);
    // AWS's ARN, or Google Cloud's path (its backends by their names, a companion marked).
    const resource = op.target.resourceArn ?? op.target.resource!;
    const backends = (status?.backends ?? []) as { kind: string; id: string; status?: string | null; companion?: boolean }[];
    const own = status?.resourceMissing ? undefined : backends.find((b) => !b.companion && (b.id === resource || resource.endsWith(`/${b.id}`) || resource.endsWith(`:${b.id}`)));
    if (!own) {
      const started = Date.parse(op.steps[op.cursor]!.startedAt ?? iso(now()));
      if (now() - started < VERIFY_RESOURCE_MS) return { status: 'wait', seconds: 15, detail: `waiting for ${resource} among its backends` };
      throw new Error(`${name} is onboarded, but its status has no backend for ${resource} after 3 minutes: see it in Workloads, and offboard it there if it should not stay`);
    }
    if (status.state !== 'AWAKE') throw new Error(`${name} ${status.state}, not AWAKE`);
    return { status: 'done', detail: `${name} AWAKE, ${backends.map((b) => `${KIND_TEXT[b.kind] ?? b.kind} ${b.id} ${b.status ?? 'unknown'}`).join(', ')}${await reported(op)}` };
  }

  // --- Google Cloud onboarding (Google Cloud manager design §8) ----------------------------------------------------------

  // The router of the operation's project and region, read again: one gone or too old since the request fails with the
  // CLI command that installs it (the manager never installs a Google Cloud router).
  async function findGoogleRouter(op: Operation): Promise<Outcome> {
    const [project, region] = [op.target.account!, op.target.region!];
    const router = await routerOf(op);
    if (!router) throw new Error(`no router in project ${project}, region ${region}: ${installCommand(project, region, deps.settings.routerVersion)}`);
    if (routerTooOld(router.version ?? '')) throw new Error(tooOldText(router.version ?? '', project, region, deps.settings.routerVersion));
    op.context.router = router;
    return { status: 'done', detail: `router ${router.name} ${router.version ?? ''}`.trim() };
  }

  // The candidate's load balancer kind (`lb.kind`), null when discovery could not tell it (the router reads it then); kept
  // in the operation.
  async function loadBalancerKindOf(op: Operation): Promise<string | null> {
    if (op.context.loadBalancer === undefined) op.context.loadBalancer = (await deps.discovery?.getCandidate(String(op.input.candidateId)))?.lb?.kind ?? null;
    return op.context.loadBalancer as string | null;
  }

  // AWS's onboarder payload with the URL map and the backend service by their names (the router's project's), and the
  // load balancer's kind.
  async function googlePayload(op: Operation): Promise<Record<string, unknown>> {
    // A standalone workload's: its resource in place of the URL map and the backend service (plan 5).
    if (op.target.resource) return { resource: op.target.resource, settings: op.input.settings ?? {}, databases: op.input.databases ?? [], ...(op.input.tags ? { tags: op.input.tags } : {}) };
    const kind = await loadBalancerKindOf(op);
    return {
      urlMap: googlePath(op.target.urlMap)!.name, backendService: googlePath(op.target.backendService)!.name, ...(kind ? { loadBalancer: kind } : {}),
      settings: op.input.settings ?? {}, databases: op.input.databases ?? [], ...(op.input.tags ? { tags: op.input.tags } : {}),
    };
  }

  // The router's dry run: the workload id it derives and the name, and the VMs and groups it names (what the tag step
  // binds), kept in the operation.
  async function googlePreviewOf(op: Operation) {
    const preview = await invokeRouter(op, 'onboarder', { action: 'preview', ...(op.input.name ? { name: op.input.name } : {}), ...(await googlePayload(op)) });
    if (op.target.resource) return googleStandalonePreview(op, preview);
    op.context.workloadId = preview?.workloadId;
    op.context.name = preview?.name;
    op.context.vms = ((preview?.vms ?? []) as { zone: string; name?: string; id: unknown }[]).map(({ zone, name, id }) => ({ zone, name, id: String(id) }));
    op.context.groups = ((preview?.groups ?? []) as { kind: string; location: string; name?: string; id: unknown }[])
      .map(({ kind, location, name, id }) => ({ kind, location, name, id: String(id) }));
    return preview as { ok: boolean; problems?: string[]; workloadId: string; name: string };
  }

  // A standalone resource's preview (plan 5): a router that does not know them answers no kind. What the tag step binds: the
  // resource (a VM's or a group's by the numeric id the scan read: the router's preview names none) and the companions.
  async function googleStandalonePreview(op: Operation, preview: Record<string, unknown> | null) {
    if (preview?.kind !== 'standalone') throw new Error(`router ${(await routerOf(op))?.name ?? ''} is older than ${STANDALONE_SINCE_GCP}: upgrade it to onboard a standalone resource (dormeto gcp routers install --project ${op.target.account} --region ${op.target.region})`);
    op.context.workloadId = preview.workloadId;
    op.context.name = preview.name;
    op.context.resource = op.target.resource;
    const c = await deps.discovery?.getCandidate(String(op.target.resource));
    const backend = c && isStandalone(c) ? c.backend : null;
    const location = backend?.location ?? '';
    op.context.vms = backend?.kind === 'instance' && backend.resourceId ? [{ zone: location, name: backend.id, id: backend.resourceId }] : [];
    op.context.groups = backend?.kind === 'asg' && backend.resourceId ? [{ kind: ZONE.test(location) ? 'zonal' : 'regional', location, name: backend.id, id: backend.resourceId }] : [];
    if ((backend?.kind === 'instance' || backend?.kind === 'asg') && !backend.resourceId) throw new Error(`the last discovery run read no id of ${op.target.resource}: run discovery again, then onboard it`);
    op.context.resourceDatabase = backend?.kind === 'cloudsql-instance' ? backend.id : null;
    return preview as unknown as { ok: boolean; problems?: string[]; workloadId: string; name: string };
  }

  // The Cloud SQL instances the onboarding was given, by name.
  const cloudSqlNamesOf = (op: Operation) => ((op.input.databases ?? []) as { kind?: unknown; id?: unknown }[])
    .flatMap((d) => (d?.kind === 'cloudsql-instance' && typeof d.id === 'string' ? [d.id] : []));

  // The tag `dormeto/managed` bound, as the command account, to the VMs and groups the preview names and to the Cloud SQL
  // instances given. The tag value and the targets are read at the first run and kept; each run binds one (a binding waits
  // up to 60 s, so the step never outlasts its function) and keeps it in `tagged` with the operation. A binding there
  // before (409) is not this operation's: never in `tagged`, never removed. A binding that fails removes those the step
  // made (one per run, see failAfterUntag), then fails the step.
  async function tag(op: Operation): Promise<Outcome> {
    if (untaggingOf(op)) return untagNext(op);
    const { tags } = google();
    const project = op.target.account!;
    if (!op.context.tagTargets) {
      const value = await tags.tagValueOf(project);
      const databases: { name: string; region: string }[] = [];
      // A Cloud SQL resource first, then the companions.
      const names = [...(op.context.resourceDatabase ? [String(op.context.resourceDatabase)] : []), ...cloudSqlNamesOf(op)];
      for (const name of names) databases.push({ name, region: await tags.sqlRegionOf(project, name) });
      op.context.tagTargets = tagTargets({
        project, number: op.target.projectNumber!, databases,
        vms: (op.context.vms ?? []) as { zone: string; name?: string; id: string }[],
        groups: (op.context.groups ?? []) as { kind: 'zonal' | 'regional'; location: string; name?: string; id: string }[],
      });
      op.context.tagValue = value;
      op.context.tagged = [];
      op.context.alreadyTagged = [];
    }
    const targets = op.context.tagTargets as TagTarget[];
    const tagged = op.context.tagged as TagTarget[];
    const already = op.context.alreadyTagged as TagTarget[];
    const target = targets[tagged.length + already.length];
    if (target) {
      try {
        (await tags.bindTag(target, op.context.tagValue as string) ? tagged : already).push(target);
      } catch (err) {
        return failAfterUntag(op, `${target.label}: ${(err as Error).message}`);
      }
      const done = tagged.length + already.length;
      if (done < targets.length) return { status: 'wait', seconds: 0, detail: `${done} of ${targets.length}`, changed: tagged.length > 0 };
    }
    if (!targets.length) return { status: 'skipped', detail: 'nothing to tag' };
    const detail = [...(tagged.length ? [`tagged ${labelsOf(tagged)}`] : []), ...(already.length ? [`already tagged ${labelsOf(already)}`] : [])].join('; ');
    return { status: tagged.length ? 'done' : 'skipped', detail };
  }

  // A refusal of the onboarding, or a binding that failed: the bindings this operation made are removed before the step fails
  // with `failure`, none in the run that met it (the router's call may have taken 300 s), then one per run of the step (a
  // removal waits up to 60 s), so that no run outlasts the operations function. Kept with the operation in `untagging`.
  type Untagging = { failure: string; removed: TagTarget[]; left: { target: TagTarget; why: string }[] };
  const untaggingOf = (op: Operation) => op.context.untagging as Untagging | undefined;
  async function failAfterUntag(op: Operation, failure: string): Promise<Outcome> {
    op.context.untagging = { failure, removed: [], left: [] } satisfies Untagging;
    if (!((op.context.tagged ?? []) as TagTarget[]).length) return untagNext(op);
    return { status: 'wait', seconds: 0, detail: `${failure}; removing the tag bindings it made` };
  }

  // The next binding this operation made removed; one whose removal fails stays in `tagged`, with why. Once none is left
  // the step fails, saying what was removed and what is still tagged.
  async function untagNext(op: Operation): Promise<Outcome> {
    const u = untaggingOf(op)!;
    const tried = (t: TagTarget) => u.left.some((l) => l.target.parent === t.parent);
    const tagged = (op.context.tagged ?? []) as TagTarget[];
    const target = tagged.find((t) => !tried(t));
    if (target) {
      try {
        await google().tags.unbindTag(target, op.context.tagValue as string);
        u.removed.push(target);
        op.context.tagged = tagged.filter((t) => t.parent !== target.parent);
      } catch (err) {
        u.left.push({ target, why: (err as Error).message });
      }
      const rest = ((op.context.tagged ?? []) as TagTarget[]).filter((t) => !tried(t)).length;
      const done = u.removed.length + u.left.length;
      if (rest) return { status: 'wait', seconds: 0, detail: `${u.failure}; removing the tag bindings it made: ${done} of ${done + rest}` };
    }
    throw new Error(`${u.failure}${[
      ...(u.removed.length ? [`; the tag bindings it made are removed: ${labelsOf(u.removed)}`] : []),
      ...(u.left.length ? [`; still tagged: ${u.left.map((l) => `${l.target.label} (${l.why})`).join(', ')}`] : []),
    ].join('')}`);
  }

  // The router's onboarding. A refusal (an error with its code: the router's, or the manager's own before any call) means
  // no router acted: the bindings this operation made are removed (one per run, see failAfterUntag) before the step fails.
  // Without a code (a timeout, a failure, an answer lost) the router may have onboarded it: nothing is removed, and the
  // step says what is kept.
  // A conflict may be this operation's own onboarding: the workflow runs the step again when an attempt's answer was lost
  // (the step's state is saved after its outcome), and the router answers "onboarded already". Its status tells: the
  // workload on this candidate's backend service is done, nothing removed; another one, or none, and the refusal stands.
  async function googleOnboard(op: Operation): Promise<Outcome> {
    if (untaggingOf(op)) return untagNext(op);
    let result;
    try {
      result = await invokeRouter(op, 'onboarder', { action: 'onboard', workloadId: op.context.workloadId, name: op.context.name, ...(await googlePayload(op)), by: op.by });
    } catch (err) {
      const message = (err as Error).message;
      const code = (err as { code?: unknown }).code;
      const keptText = (why: string) => {
        const kept = (op.context.tagged ?? []) as TagTarget[];
        return kept.length ? `${why}the tag bindings it made are kept, as the router may have onboarded it: ${labelsOf(kept)}` : '';
      };
      if (code === 'conflict') {
        const earlier = await onboardedEarlier(op);
        if (earlier.onboarded) return { status: 'done', detail: earlier.onboarded };
        if (earlier.unread) throw new Error(`${message}; its status can't be read (${earlier.unread})${keptText(': ')}`);
      }
      if (code) return failAfterUntag(op, message);
      throw new Error(`${message}${keptText('; ')}`);
    }
    return { status: 'done', detail: (result?.steps ?? []).filter((x: { status: string }) => x.status === 'done').map((x: { name: string }) => x.name).join(', ') };
  }

  // Whether the router has the operation's workload on the candidate's backend service (`onboarded`: the step's detail);
  // `unread`: its status was lost too (no code), which can't tell. A refused status (the workload unknown) is no.
  async function onboardedEarlier(op: Operation): Promise<{ onboarded?: string; unread?: string }> {
    if (op.target.resource) {
      try {
        const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.context.workloadId });
        return status?.resource === op.target.resource ? { onboarded: `the router already had workload ${op.context.workloadId} on ${op.target.resource}: an earlier attempt onboarded it` } : {};
      } catch (err) {
        return (err as { code?: unknown }).code ? {} : { unread: (err as Error).message };
      }
    }
    const service = googlePath(op.target.backendService)!.name;
    try {
      const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.context.workloadId });
      return status?.backendService === service ? { onboarded: `the router already had workload ${op.context.workloadId} on backend service ${service}: an earlier attempt onboarded it` } : {};
    } catch (err) {
      return (err as { code?: unknown }).code ? {} : { unread: (err as Error).message };
    }
  }

  // The router's status of the new workload: the candidate's backend service, no issue, not FAILED.
  async function googleVerify(op: Operation): Promise<Outcome> {
    if (op.target.resource) return standaloneVerify(op);
    const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.context.workloadId });
    const expected = googlePath(op.target.backendService)!.name;
    const issues = (status?.issues ?? []) as string[];
    const head = `${op.context.name} ${status?.state}`;
    if (status?.backendService !== expected || issues.length || status?.state === 'FAILED') {
      throw new Error([
        head, ...(status?.backendService !== expected ? [`backend service ${status?.backendService ?? 'none'} instead of ${expected}`] : []), ...(issues.length ? [`issues: ${issues.join('; ')}`] : []),
      ].join(', '));
    }
    return { status: 'done', detail: `${head}, backend service ${expected}` };
  }

  // --- Google Cloud offboarding (Google Cloud manager design §8) ---------------------------------------------------------

  // A name the router's status gives, as the manager's path (@dormeto/fleet/clouds' rule, the router's `lb`): a regional or
  // internal load balancer's in its region (the router's when the status says none), the others' global.
  const googlePathOf = (op: Operation, kind: 'backendServices' | 'urlMaps', name: string, lb: { kind?: string; region?: string } | undefined) =>
    googleServicePath(op.target.account!, kind, name, lb, op.target.region!);

  // The router's status of the workload. What only the CLI undoes is refused before anything changes, in the router's
  // words (router gcp/src/actions.mjs's offboard, `cli-only`): a GKE workload's Kubernetes access, and the request logs
  // its onboarding turned on. Kept for the next steps: the URL map's path (the lock), the backend service's (the
  // candidate), and what the untag removes the tag from: the VMs and managed groups by the numeric ids the onboarding
  // stored, the Cloud SQL instances in their regions, with the tag value, read here so that one that can't be read fails
  // before anything changes. A VM or group without an id (an older onboarding) is named: the manager can't remove its tag;
  // a Cloud SQL instance whose region read answers 404 is gone: nothing to untag there.
  async function googleLocate(op: Operation): Promise<Outcome> {
    const [project, region, workloadId] = [op.target.account!, op.target.region!, op.target.workloadId!];
    const status = await invokeRouter(op, 'controller', { action: 'status', workloadId });
    const backends = (status?.backends ?? []) as { kind?: string; id?: string; location?: string; resourceId?: string }[];
    const why = backends.some((b) => b.kind === 'k8s') ? 'a GKE workload\'s Kubernetes access is the CLI\'s to remove'
      : status?.requestLogs?.before ? 'its onboarding turned its backend service\'s request logs on, which the CLI sets back' : null;
    if (why) throw new Error(`cannot offboard ${workloadId} through the manager: ${why}: dormeto gcp workloads offboard ${workloadId} --project ${project} --region ${region}`);
    if (status?.kind === 'standalone') {
      // A standalone workload (plan 5): its resource, the candidate's id; no URL map to lock. Its resource missing: nothing to
      // wake, the router offboards it in any state (the AWS rule, plan 1's fix wave).
      if (typeof status.resource !== 'string') throw new Error(`the router's status of ${workloadId} names no resource`);
      op.context.resource = status.resource;
      if (status.resourceMissing === true) op.context.resourceMissing = true;
    } else {
      if (typeof status?.backendService !== 'string' || typeof status?.urlMap !== 'string') throw new Error(`the router's status of ${workloadId} names no backend service and URL map`);
      const lb = status.lb as { kind?: string; region?: string } | undefined;
      op.context.backendService = googlePathOf(op, 'backendServices', status.backendService, lb);
      op.context.urlMap = googlePathOf(op, 'urlMaps', status.urlMap, lb);
    }
    op.context.wakeTimeoutSeconds = status.settings?.wakeTimeoutSeconds ?? 600;
    op.context.name = status.name ?? workloadId;
    op.context.state = status.state;
    locatedBackends(op, status.backends);
    const vms: { zone: string; id: string; name?: string }[] = [];
    const groups: { kind: 'zonal' | 'regional'; location: string; id: string; name?: string }[] = [];
    const databases: { name: string; region: string }[] = [];
    const byHand: string[] = [];
    const gone: string[] = [];
    for (const b of backends) {
      const [location, name, id] = [String(b.location), String(b.id), b.resourceId];
      if (b.kind === 'instance') {
        if (id) vms.push({ zone: location, id, name });
        else byHand.push(`VM ${location}/${name}`);
      } else if (b.kind === 'asg') {
        if (id) groups.push({ kind: ZONE.test(location) ? 'zonal' : 'regional', location, id, name });
        else byHand.push(`managed instance group ${location}/${name}`);
      } else if (b.kind === 'cloudsql-instance' && b.id) {
        try {
          databases.push({ name: b.id, region: await google().tags.sqlRegionOf(project, b.id) });
        } catch (err) {
          if (!(err instanceof GoogleError && err.status === 404)) throw new Error(`Cloud SQL instance ${b.id}: ${(err as Error).message}`);
          gone.push(`Cloud SQL instance ${b.id}`);
        }
      }
    }
    const untag = tagTargets({ project, number: op.target.projectNumber!, vms, groups, databases });
    // Its words name the command that gives the manager's command account access to it (`dormeto gcp connect`).
    if (untag.length) op.context.tagValue = await google().tags.tagValueOf(project);
    op.context.untag = untag;
    op.context.untagByHand = byHand;
    const unknown = byHand.length ? `; no resource id stored for ${byHand.join(', ')} (an older onboarding): the manager can't remove the tag dormeto/managed there` : '';
    const missing = gone.length ? `; ${gone.join(', ')} not found: nothing to untag there` : '';
    return { status: 'done', detail: `${op.context.name} ${status.state}${op.context.resourceMissing ? ', its resource missing' : ''}${unknown}${missing}` };
  }

  // The router's offboarding, as AWS's step. Run again after an attempt whose answer was lost, it finds the workload gone
  // (the router deletes its configuration last): done, and the untag follows.
  async function googleOffboard(op: Operation): Promise<Outcome> {
    let result;
    try {
      result = await invokeRouter(op, 'onboarder', { action: 'offboard', workloadId: op.target.workloadId, by: op.by, ...forceOf(op) });
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'not_found') throw err;
      if (forcedDown(op)) return { status: 'done', detail: alreadyOffboarded(op) };
      return { status: 'done', detail: `the router no longer has workload ${op.target.workloadId}: offboarded already` };
    }
    return { status: 'done', detail: offboarded(op, result) };
  }

  // The tag `dormeto/managed` removed, as the command account, with the value the locate read, from what it kept: one
  // target per run (a removal waits up to 60 s), each taken out of `untag` once done. A binding gone already (none
  // listed, or a 404) is nothing to remove. A failure that passes (Google's 429, a 5xx, no answer) is tried again later,
  // as the engine's other transient errors, until its retries are spent; another (a 403) fails the step at once. Either
  // way the failure names every target still tagged. Said: what was untagged, what was not tagged, what to untag by hand.
  async function untagOffboarded(op: Operation): Promise<Outcome> {
    const left = (op.context.untag ?? []) as TagTarget[];
    const byHand = (op.context.untagByHand ?? []) as string[];
    const untagged = (op.context.untagged ??= []) as TagTarget[];
    const absent = (op.context.notTagged ??= []) as TagTarget[];
    const target = left[0];
    if (target) {
      const { tags } = google();
      let removed = 0;
      try {
        removed = await tags.unbindTag(target, op.context.tagValue as string);
      } catch (err) {
        if (!(err instanceof GoogleError && err.status === 404)) {
          const failed = `${target.label}: ${(err as Error).message}; still tagged: ${[...left.map((t) => t.label), ...byHand].join(', ')}${untagged.length ? `; untagged ${labelsOf(untagged)}` : ''}`;
          if (err instanceof GoogleError && (err.status === 0 || err.status === 429 || err.status >= 500)) throw new RetryLater(failed);
          throw new Error(failed);
        }
      }
      (removed > 0 ? untagged : absent).push(target);
      op.context.untag = left.slice(1);
      const done = untagged.length + absent.length;
      if (left.length > 1) return { status: 'wait', seconds: 0, detail: `${done} of ${done + left.length - 1}`, changed: untagged.length > 0 };
    }
    if (!untagged.length && !absent.length && !byHand.length) return { status: 'skipped', detail: 'nothing to untag' };
    const detail = [
      ...(untagged.length ? [`untagged ${labelsOf(untagged)}`] : []),
      ...(absent.length ? [`not tagged ${labelsOf(absent)}`] : []),
      ...(byHand.length ? [`remove the tag dormeto/managed from ${byHand.join(', ')} by hand: an older onboarding stored no resource id`] : []),
    ].join('; ');
    return { status: untagged.length ? 'done' : 'skipped', detail };
  }

  // The target of an operation, and the key no second operation may claim at the same time.
  async function targetOf(type: WorkflowType, input: Record<string, unknown>): Promise<{ target: Record<string, string>; activeKey: string }> {
    if (type === 'exclude' || type === 'lift-exclusion') {
      const e = await deps.discovery?.getExclusion(String(input.exclusionId));
      if (!e) throw new Error(`unknown exclusion: ${input.exclusionId}`);
      return { target: { exclusionId: e.id, account: e.target.account }, activeKey: `EXCL#${e.id}` };
    }
    if (type === 'onboard') {
      const c = await deps.discovery?.getCandidate(String(input.candidateId));
      // A standalone candidate (vision standalone workloads design §6): its resource is the target and the claim.
      if (c && isStandalone(c) && cloudOf(c.account) === 'gcp') return googleStandaloneTarget(c, input);
      if (c && isStandalone(c)) return { target: { account: c.account, region: c.region, resourceArn: c.resourceArn ?? c.id }, activeKey: `RES#${c.resourceArn ?? c.id}` };
      if (c && cloudOf(c.account) === 'gcp') return googleOnboardTarget(c, input);
      // A Google Cloud resource the last scan did not list (plan 5's safety net: the router cannot see a backend service).
      if (!c && GOOGLE_RESOURCE_PATH.test(String(input.candidateId))) {
        // The advice as the perimeter is (final review, minor 7), when the store says it.
        const stored = await (deps.discovery as { getConfig?: () => Promise<{ config: { standalone?: string } } | null> } | undefined)?.getConfig?.().catch(() => null);
        throw new Error(notListed(String(input.candidateId), stored?.config.standalone === 'on'));
      }
      if (!c || !c.targetGroupArn) throw new Error(`unknown candidate: ${input.candidateId}`);
      return { target: { account: c.account, region: c.region, targetGroupArn: c.targetGroupArn, loadBalancerArn: c.loadBalancerArn ?? '' }, activeKey: `TG#${c.targetGroupArn}` };
    }
    if (type === 'connect-account' || type === 'disconnect-account') {
      const account = String(input.account);
      if (!isAccount(account)) throw new Error(`bad account: ${input.account}`);
      const regions = input.regions;
      if (!Array.isArray(regions) || !regions.every((r) => typeof r === 'string' && isRegion('aws', r))) throw new Error(`bad regions: ${JSON.stringify(regions)}`);
      return { target: { account }, activeKey: `ACCT#${account}` };
    }
    const account = String(input.account);
    const region = String(input.region);
    if (type === 'offboard') {
      const target: Record<string, string> = { account, region, router: String(input.router), workloadId: String(input.workloadId) };
      // On Google Cloud, the router's region and the project's number, which the tag bindings it removes name.
      if (cloudOf(account) === 'gcp') {
        if (!isRegion('gcp', region)) throw new Error(`bad router region: ${input.region}`);
        if (typeof input.projectNumber !== 'string' || !PROJECT_NUMBER.test(input.projectNumber)) throw new Error(`bad project number: ${input.projectNumber}`);
        target.projectNumber = input.projectNumber;
      }
      return { target, activeKey: `WL#${account}#${region}#${input.workloadId}` };
    }
    return { target: { account, region }, activeKey: `ROUTER#${account}#${region}` };
  }

  async function create(type: WorkflowType, input: Record<string, unknown>, by: string): Promise<Operation> {
    const { target, activeKey } = await targetOf(type, input);
    const id = newId();
    const claim = await records.claimActive(activeKey, id, ACTIVE_TTL);
    if (!claim.ok) throw new Conflict(claim.operationId);
    const at = iso(now());
    const op: Operation = {
      id, type, target, input, status: 'running', steps: planOf(type, target).map((name) => ({ name, status: 'pending' })), cursor: 0,
      holds: { locks: [], slots: [] }, activeKey, context: {}, by, createdAt: at, updatedAt: at,
    };
    await records.putOperation(op);
    try {
      op.executionArn = await deps.start(op);
    } catch (err) {
      await finish(op, 'failed', `workflow not started: ${(err as Error).message}`);
      throw err;
    }
    // Started: the workflow runs it whatever happens now, so create never throws past this point (a caller undoing what it
    // did would leave the workflow acting alone); only its execution's name would be missing from the record.
    await records.putOperation(op).catch((err) => deps.log.warn('OperationNotUpdated', { id, error: (err as Error).message }));
    deps.log.info('OperationCreated', { id, type, target, by });
    return op;
  }

  // --- Steps -----------------------------------------------------------------------------------------------------------

  const routerOf = async (op: Operation) => (await deps.routers()).find((r) => r.account === op.target.account && r.region === op.target.region) ?? null;
  const access = (op: Operation) => deps.target(op.target.account!, op.target.region!);

  async function filledBlueprint(op: Operation) {
    const { blueprint, zip, codeSha256 } = await deps.bundle();
    const filled = fill(blueprint, { name: routerName, region: op.target.region!, account: op.target.account!, partition: 'aws', ...deps.settings.routerSettings });
    return { blueprint: filled, zip, codeSha256 };
  }

  // The router's roles that call the clusters (their access entries).
  async function routerRolesOf(op: Operation) {
    const { blueprint } = await filledBlueprint(op);
    return blueprint.roles.filter((r) => ['controller', 'waker', 'onboarder'].includes(r.key)).map((r) => `arn:aws:iam::${op.target.account}:role${r.path}${r.name}`);
  }

  // The proxies kept on the router's record (the removals read them), written when they changed.
  async function saveProxies(op: Operation, proxies: ProxyRecord[]) {
    const installed = await records.getRouter(op.target.account!, op.target.region!);
    if (installed && JSON.stringify(installed.proxies ?? []) !== JSON.stringify(proxies)) await records.putRouter({ ...installed, proxies });
  }
  const stepStart = (op: Operation) => Date.parse(op.steps[op.cursor]?.startedAt ?? iso(now()));

  async function installer(op: Operation) {
    const { blueprint, zip, codeSha256 } = await filledBlueprint(op);
    const target = await access(op);
    const boundaryArn = `arn:aws:iam::${op.target.account}:policy/DmtRouterBoundary`;
    return { blueprint, run: target.installer({ boundaryArn, principals: deps.settings.principals, zip: async () => zip, codeSha256 }) };
  }

  // The forwarder of the router bundle (routers 0.23.0 and later), filled for the operation's account.
  async function forwarderOf(op: Operation) {
    const { blueprint } = await deps.bundle();
    if (!blueprint.forwarder) throw new Error(`the router bundle ${blueprint.router?.version ?? ''} has no forwarder: routers 0.23.0 or later`);
    return fill(blueprint.forwarder, { name: routerName, account: op.target.account!, partition: 'aws', ...deps.settings.routerSettings });
  }
  // The installer of the account in a region (IAM is the account's: any region does for the role).
  const regionsOf = (op: Operation) => (op.input.regions as string[]) ?? [];
  async function regionInstaller(op: Operation, region: string) {
    const target = await deps.target(op.target.account!, region);
    return target.installer({ boundaryArn: `arn:aws:iam::${op.target.account}:policy/DmtRouterBoundary`, principals: deps.settings.principals, zip: async () => new Uint8Array(), codeSha256: '' });
  }
  const stepsOf = (results: StepResult[]): Outcome => {
    const details = results.flatMap((r) => (r.status === 'done' && r.detail ? [r.detail] : []));
    return details.length ? { status: 'done', detail: details.join('; ') } : { status: 'skipped' };
  };

  async function lock(op: Operation, key: string, what: string): Promise<Outcome> {
    if (await records.acquireLock(key, op.id, LOCK_LEASE)) {
      if (!op.holds.locks.includes(key)) op.holds.locks.push(key);
      return { status: 'done' };
    }
    throw new Busy(`another operation holds the ${what}`);
  }

  const installing = (op: Operation) => op.context.install === true;
  const invokeRouter = async (op: Operation, fn: 'controller' | 'onboarder', payload: Record<string, unknown>) => {
    const router = op.context.router as RouterRef;
    if (router.cloud === 'gcp') return googleCall(router, payload);
    const arn = fn === 'controller' ? router.controller : router.onboarder;
    if (!arn) throw new Error(`router ${router.name} has no onboarder: upgrade it to 0.17.0 or later`);
    return (await access(op)).invoke(arn, payload);
  };

  // A Google Cloud router's upgrade of itself (router upgrade design 2026-12-06 §6.2), under the router's lock.
  // Before the request (a first run, or a run again after a crash that lost what the step had written):
  // - the release must name the image (else `no-release`, the router not called);
  // - the router's last upgrade is read first: one that runs to the release's version is followed, whatever else the router
  //   answers or not (its controller may be being replaced); one that failed to that version since this operation began
  //   is this step's own, and fails it with the router's error (no second request hides it);
  // - then the verdict the API showed is made again from the router's answer now, and fails the step with its reason and
  //   sentence; a router already at the release, with no upgrade to it unfinished, ends the step (the CLI upgraded it);
  // - then the `upgrade` action is sent with the release's pin (never another digest) and who asked. A request the router
  //   refuses with a reason (the router's `refused.reason`): `upgrade-running` is followed when its last upgrade, read
  //   then, runs to that version; any other reason, or `upgrade-running` unconfirmed, fails the step with
  //   `<reason>: <the router's words>`, as the verdict's failures read. A failure without a reason is followed when the
  //   router's last upgrade runs to that version, else thrown as it is.
  // Then the router's last upgrade is read every 10 s, its step as the detail, for up to 16 minutes (the router ends one
  // itself after 15, so the end is the router's own): `done` for the release's version ends the step, with the version on
  // the router's record as an AWS upgrade writes it; `failed` for it fails the step with the router's error. Every failure
  // is thrown: the operation's end frees the lock.
  async function upgradeGoogleRouter(op: Operation): Promise<Outcome> {
    const router = op.context.router as RouterRef;
    const [project, region] = [op.target.account!, op.target.region!];
    const pin = deps.googlePin ?? releasedGooglePin;
    type Last = { state?: string; step?: string; error?: string; version?: string; startedAt?: number };
    // The version on the router's record from now: the views show it before the router's next report.
    // An upgrade that ended: the mark of an unfinished one goes.
    const record = async (version: string, build: string | undefined) => {
      const installed = await records.getRouter(project, region);
      if (!installed) return;
      const { upgradeUnfinished: _mark, ...rest } = installed;
      await records.putRouter({ ...rest, version, ...(build !== undefined ? { build } : {}), installedAt: iso(now()) });
    };
    // The router's upgrade to the release failed or did not end: it may run that version with its upgrade unfinished. Marked
    // on its record, so the routers' views ask the router and offer the upgrade again; then the step's failure.
    const unfinished = async (version: string, message: string): Promise<never> => {
      const installed = await records.getRouter(project, region).catch(() => null);
      if (installed && installed.upgradeUnfinished !== version) {
        await records.putRouter({ ...installed, upgradeUnfinished: version }).catch((err) => deps.log.warn('RouterNotMarked', { project, region, error: (err as Error).message }));
      }
      throw new Error(message);
    };
    const last = async () => await invokeRouter(op, 'controller', { action: 'upgrade', op: 'get' }) as Last | null;
    const follow = (version: string, step: string | undefined): Outcome => {
      op.context.upgrade = { version, sentAt: now(), step: step ?? 'queued' };
      return { status: 'wait', seconds: UPGRADE_READ_S, detail: step ?? 'queued', changed: true };
    };
    const following = op.context.upgrade as { version: string; sentAt: number; step: string } | undefined;
    if (!following) {
      if (pin.version === null || pin.version !== deps.settings.routerVersion) {
        const verdict = googleUpgrade(null, { project, region, version: router.version ?? '' }, pin, deps.settings.routerVersion);
        throw new Error(verdict.possible ? 'no-release' : `${verdict.reason}: ${verdict.text}`);
      }
      const { version, digests, access } = pin;
      const runs = (state: Last | null | undefined) => state?.state === 'running' && state.version === version;
      // A router before the action refuses this read: its verdict below says so.
      // This step's own upgrade, failed: one to the release's version started since the operation began.
      const own = (state: Last | null | undefined) => state?.state === 'failed' && state.version === version && typeof state.startedAt === 'number' && state.startedAt >= Date.parse(op.createdAt);
      const ownFailure = (state: Last) => unfinished(version, state.error ?? `the router's upgrade failed at ${state.step ?? 'its start'}`);
      const before = await last().catch(() => null);
      if (runs(before)) return follow(version, before!.step);
      if (own(before)) return ownFailure(before!);
      const info = await invokeRouter(op, 'controller', { action: 'router' }) as { router?: { version?: string; build?: string }; upgrade?: GoogleUpgradeAnswer } | null;
      // The same from the router's details (the read above failed, or the upgrade started between the two).
      const said = info?.upgrade?.last as Last | null | undefined;
      if (runs(said)) return follow(version, said!.step);
      if (own(said)) return ownFailure(said!);
      const running = typeof info?.router?.version === 'string' ? info.router.version : router.version ?? '';
      const verdict = googleUpgrade(info?.upgrade ?? null, { project, region, version: running }, pin, deps.settings.routerVersion);
      if (!verdict.possible && verdict.reason === 'up-to-date') {
        await record(running, info?.router?.build);
        return { status: 'done', detail: `router ${running}` };
      }
      if (!verdict.possible) throw new Error(`${verdict.reason}: ${verdict.text}`);
      try {
        await invokeRouter(op, 'controller', { action: 'upgrade', version, digests, access, by: op.by });
      } catch (err) {
        const reason = (err as { reason?: unknown }).reason;
        const reasoned = typeof reason === 'string' && reason !== '';
        if (!reasoned || reason === UPGRADE_RUNNING) {
          const state = await last().catch(() => null);
          if (runs(state)) return follow(version, state!.step);
        }
        if (!reasoned) throw err;
        const { code } = err as { code?: unknown };
        throw Object.assign(new Error(`${reason}: ${(err as Error).message}`), code !== undefined ? { code } : {}, { reason });
      }
      return follow(version, 'queued');
    }
    // While its controller is replaced, the router may not answer: read again until the limit. What it says of another
    // version is not this upgrade's.
    let state: Last | null = null;
    let detail: string;
    try {
      const read = await last();
      if (read?.version === following.version) state = read;
      following.step = state?.step ?? following.step;
      detail = following.step;
    } catch (err) {
      detail = `${following.step}: no answer (${(err as Error).message})`;
    }
    if (state?.state === 'done') {
      const info = await invokeRouter(op, 'controller', { action: 'router' }).catch(() => null) as { router?: { version?: string; build?: string } } | null;
      const version = typeof info?.router?.version === 'string' ? info.router.version : following.version;
      await record(version, info?.router?.build);
      return { status: 'done', detail: `router ${version}` };
    }
    if (state?.state === 'failed') return unfinished(following.version, state.error ?? `the router's upgrade failed at ${following.step}`);
    if (now() - following.sentAt > UPGRADE_MAX) {
      return unfinished(following.version, `the router's upgrade has not ended after ${UPGRADE_MAX / MINUTE} minutes (${detail}): upgrade again once the router says how it ended, or ${installCommand(project, region, following.version)}`);
    }
    return { status: 'wait', seconds: UPGRADE_READ_S, detail };
  }

  // The new workload in the manager at once (vision refusals design §2): a router 0.37.0 or later publishes its row; an
  // older one, or one of unknown version, is not asked (an unknown action is a Lambda error for it). A failed report
  // never fails the onboarding: the router's next check lists the workload.
  async function reported(op: Operation): Promise<string> {
    if (!atLeast((op.context.router as RouterRef).version, REPORT_SINCE)) return '';
    try {
      await invokeRouter(op, 'controller', { action: 'report', workloadId: op.context.workloadId });
      return '; in the manager now';
    } catch (err) {
      deps.log.warn('WorkloadNotReported', { operation: op.id, workloadId: op.context.workloadId, error: (err as Error).message });
      return `; in the manager at the router's next check (report: ${(err as Error).message})`;
    }
  }

  async function updateCandidate(op: Operation, change: (c: AnyCandidate) => AnyCandidate): Promise<Outcome> {
    // An offboarding's candidate: its target group, a Google Cloud one's backend service (its path).
    const id = String(op.input.candidateId ?? op.context.targetGroupArn ?? op.context.backendService ?? op.context.resourceArn ?? op.context.resource ?? '');
    const c = id ? await deps.discovery?.getCandidate(id) : null;
    if (!c) return { status: 'skipped', detail: 'no discovery candidate' };
    await deps.discovery!.replaceCandidates([restatus(change(c), iso(now()))], [c]);
    return { status: 'done' };
  }

  // The offboarding's pause, when the router's status shows the workload has one: its own, no exclusion's nor its router's. A
  // status that cannot be read says nothing: the failure keeps its own words.
  async function offboardingPause(op: Operation): Promise<{ keepAsleep?: unknown } | null> {
    try {
      const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.target.workloadId });
      const pauses = (Array.isArray(status?.pauses) ? status.pauses : []) as { scope?: unknown; reason?: unknown; keepAsleep?: unknown; exclusionId?: unknown }[];
      return pauses.find((p) => p?.reason === 'offboarding' && p.scope === 'workload' && !p.exclusionId) ?? null;
    } catch {
      return null;
    }
  }

  async function run(op: Operation, name: string): Promise<Outcome> {
    if (name.startsWith('install ')) {
      if (op.type === 'onboard' && !installing(op)) return { status: 'skipped' };
      const { blueprint, run: inst } = await installer(op);
      return inst.install(name.slice('install '.length) as InstallStep, blueprint);
    }
    if (name.startsWith('uninstall ')) {
      const { blueprint, run: inst } = await installer(op);
      return inst.uninstall(name.slice('uninstall '.length) as UninstallStep, blueprint);
    }
    switch (name) {
      case 'forwarder role': {
        // Recorded before anything is created: a connect failing part-way is still disconnected (R5c review I4).
        const current = await deps.discovery!.getConnection(op.target.account!);
        await deps.discovery!.putConnection({
          ...(current ?? { connectedAt: iso(now()) }), account: op.target.account!, regions: [...new Set([...(current?.regions ?? []), ...regionsOf(op)])].sort(),
          status: current?.status === 'connected' ? 'connected' : 'connecting',
        });
        return (await regionInstaller(op, regionsOf(op)[0] ?? 'us-east-1')).forwarder.role(await forwarderOf(op));
      }
      case 'forwarder rules': {
        const f = await forwarderOf(op);
        const results: StepResult[] = [];
        for (const region of regionsOf(op)) results.push(await (await regionInstaller(op, region)).forwarder.rule(f));
        return stepsOf(results);
      }
      case 'connected': {
        const current = await deps.discovery!.getConnection(op.target.account!);
        await deps.discovery!.putConnection({ account: op.target.account!, regions: [...new Set([...(current?.regions ?? []), ...regionsOf(op)])].sort(), status: 'connected', connectedAt: iso(now()) });
        return { status: 'done' };
      }
      case 'remove forwarder rules': {
        // Every region connected, whatever the operation names.
        const connected = (await deps.discovery!.getConnection(op.target.account!))?.regions ?? [];
        op.context.regions = [...new Set([...regionsOf(op), ...connected])];
        const f = await forwarderOf(op);
        const results: StepResult[] = [];
        for (const region of op.context.regions as string[]) results.push(await (await regionInstaller(op, region)).forwarder.removeRule(f));
        return stepsOf(results);
      }
      case 'remove forwarder role':
        return (await regionInstaller(op, (op.context.regions as string[] | undefined)?.[0] ?? 'us-east-1')).forwarder.removeRole(await forwarderOf(op));
      case 'disconnected': {
        if (!(await deps.discovery!.getConnection(op.target.account!))) return { status: 'skipped' };
        await deps.discovery!.deleteConnection(op.target.account!);
        return { status: 'done' };
      }
      case 'find router': {
        if ((op.type === 'onboard' || op.type === 'upgrade-router') && onGoogle(op.target)) return findGoogleRouter(op);
        const router = await routerOf(op);
        const where = `${op.target.account}/${op.target.region}`;
        if (op.type === 'install-router') {
          if (router) throw new Error(`router ${router.name} is already in ${where}`);
          op.context.install = true;
          return { status: 'done', detail: `no router in ${where}` };
        }
        if (op.type === 'onboard') {
          if (router?.uninstalling) throw new Error(`router ${router.name} is being uninstalled`);
          if (router) {
            op.context.router = router;
            return { status: 'done', detail: `router ${router.name}` };
          }
          op.context.install = true;
          return { status: 'done', detail: `no router in ${where}: installing ${routerName}` };
        }
        if (!router) throw new Error(`no router in ${where}`);
        if (op.type === 'cluster-access') {
          op.context.router = router;
          return { status: 'done', detail: `router ${router.name} ${router.version ?? ''}`.trim() };
        }
        if (router.source !== 'manager') throw new Error(`router ${router.name} was installed by Terraform: remove it with Terraform`);
        op.context.router = router;
        op.context.install = true;
        return { status: 'done', detail: `router ${router.name} ${router.version ?? ''}`.trim() };
      }
      case 'lock router':
        if (op.type === 'onboard' && !installing(op)) return { status: 'skipped' };
        return lock(op, `ROUTER#${op.target.account}#${op.target.region}`, 'router');
      case 'register router': {
        if (op.type === 'onboard' && !installing(op)) return { status: 'skipped' };
        const { blueprint } = await filledBlueprint(op);
        const fn = (key: string) => `arn:aws:lambda:${op.target.region}:${op.target.account}:function:${blueprint.functions.find((f) => f.key === key)!.name}`;
        // The proxies made before stay recorded: their removals read them.
        const proxies = (await records.getRouter(op.target.account!, op.target.region!))?.proxies;
        const router = {
          name: blueprint.router.name, account: op.target.account!, region: op.target.region!, controller: fn('controller'), onboarder: fn('onboarder'),
          version: blueprint.router.version, build: blueprint.router.build, installedBy: op.by, installedAt: iso(now()),
        };
        await records.putRouter({ ...router, ...(proxies ? { proxies } : {}) });
        op.context.router = { ...router, source: 'manager' };
        return { status: 'done', detail: `${router.name} ${router.version}` };
      }
      case 'access entries': {
        const kubernetes = await kubernetesOf(op);
        if (op.type === 'onboard' && !kubernetes) return { status: 'skipped' };
        const router = op.context.router as RouterRef;
        if (router.source === 'terraform') {
          if (kubernetes) op.context.clusters = [kubernetes.cluster];
          return { status: 'skipped', detail: `router ${router.name} is written in Terraform: its access entries are the customer's (module eks-access)` };
        }
        const routerRoles = await routerRolesOf(op);
        const discoveryRole = `arn:aws:iam::${op.target.account}:role/${deps.settings.discoveryRole ?? 'DmtDiscoveryRole'}`;
        let results;
        try {
          results = await ensureClusterAccess((await access(op)).eks, { routerRoles, discoveryRole });
        } catch (err) {
          // A router's install or upgrade goes on without its clusters; what needs a cluster fails.
          if (err instanceof ClusterAccessDenied && (op.type === 'install-router' || op.type === 'upgrade-router')) return { status: 'skipped', detail: err.message };
          throw err;
        }
        op.context.clusters = results.filter((r) => r.ready).map((r) => r.cluster);
        if (results.some((r) => r.status === 'done')) op.context.entriesAt = now();
        if (!results.length) return { status: 'skipped', detail: 'no EKS cluster in the account and region' };
        return { status: results.some((r) => r.status === 'done') ? 'done' : 'skipped', detail: results.map((r) => r.detail).join('; ') };
      }
      case 'kubernetes proxies': {
        const kubernetes = await kubernetesOf(op);
        if (op.type === 'onboard' && !kubernetes) return { status: 'skipped' };
        const router = op.context.router as RouterRef;
        if (router.source === 'terraform') return { status: 'skipped', detail: `router ${router.name} is written in Terraform: its proxies are the customer's (module kubernetes-proxy)` };
        const { blueprint, zip, codeSha256 } = await filledBlueprint(op);
        if (!blueprint.kubeProxy) return { status: 'skipped', detail: `the router bundle ${blueprint.router.version} has no Kubernetes proxy: routers 0.33.0 or later` };
        const existing = (await records.getRouter(op.target.account!, op.target.region!))?.proxies ?? [];
        let result;
        try {
          result = await ensureKubernetesProxies((await access(op)).kubeProxies, {
            account: op.target.account!, region: op.target.region!, routerName, kubeProxy: blueprint.kubeProxy, trust: blueprint.roles.find((r) => r.key === 'controller')!.trust,
            boundaryArn: `arn:aws:iam::${op.target.account}:policy/DmtRouterBoundary`, zip, codeSha256, existing, since: stepStart(op), now: now(),
            ...(deps.settings.version ? { managerVersion: deps.settings.version } : {}),
          });
        } catch (err) {
          const made = proxiesOf(err);
          if (made) await saveProxies(op, made);
          // A router's install, upgrade or cluster access goes on without the proxies (its other clusters are checked); an
          // onboarding fails when its candidate's cluster needs one.
          if (err instanceof KubeProxyAccessDenied && ORGANIZATION_ACCESS_STEPS.has(op.type as WorkflowType) && !(kubernetes && err.clusters.includes(kubernetes.cluster))) {
            op.context.clusters = ((op.context.clusters as string[] | undefined) ?? []).filter((c) => !err.clusters.includes(c));
            return { status: 'skipped', detail: err.message };
          }
          throw err;
        }
        await saveProxies(op, result.proxies);
        const detail = result.outcomes.map((o) => o.detail).join('; ');
        const pending = result.outcomes.filter((o) => o.status === 'pending');
        const changed = result.outcomes.some((o) => o.status === 'done' || o.changed);
        if (pending.length) return { status: 'wait', seconds: Math.min(...pending.map((o) => o.seconds ?? 10)), detail, changed };
        if (!result.outcomes.length) return { status: 'skipped', detail: 'no EKS cluster in the account and region' };
        // A cluster's proxy that failed (ruling 24): the router's install, upgrade or cluster access fails naming every such
        // cluster; an onboarding only when its candidate's cluster is one (the others are named in the detail, unchecked).
        const failed = result.outcomes.filter((o) => o.status === 'failed');
        if (failed.length) {
          const own = kubernetes && failed.find((o) => o.cluster === kubernetes.cluster);
          if (op.type !== 'onboard') throw new Error(failed.map((o) => o.detail).join('; '));
          if (own) throw new Error(own.detail);
          op.context.clusters = ((op.context.clusters as string[] | undefined) ?? []).filter((c) => !failed.some((o) => o.cluster === c));
        }
        return { status: changed ? 'done' : 'skipped', detail };
      }
      case 'check clusters': {
        const clusters = (op.context.clusters as string[] | undefined) ?? [];
        if (!clusters.length) return { status: 'skipped' };
        const kubernetes = await kubernetesOf(op);
        const checks: { cluster: string; reachable: boolean; allowed: boolean; missing: string[]; reason?: string; via?: 'direct' | 'proxy'; proxy?: { name: string; version: string | null } }[] = [];
        for (const cluster of clusters) {
          try {
            checks.push(await invokeRouter(op, 'controller', { action: 'clusterCheck', cluster, ...(kubernetes?.cluster === cluster ? { namespace: kubernetes.namespace } : {}) }));
          } catch (err) {
            if (/unknown action/.test((err as Error).message)) return { status: 'skipped', detail: `router ${(op.context.router as RouterRef).name} is older than 0.29.0: no cluster check` };
            throw err;
          }
        }
        // Entries just made: a cluster that does not know the router's role yet is asked again.
        const entriesAt = op.context.entriesAt as number | undefined;
        if (entriesAt && now() - entriesAt < ENTRY_PROPAGATION_MS && checks.some((c) => c.reachable && !c.allowed && !c.missing?.length)) {
          return { status: 'wait', seconds: 15, detail: 'the cluster takes the new access entries' };
        }
        // Kept on the router: its view lists the clusters with their reach and rights.
        const installed = await records.getRouter(op.target.account!, op.target.region!);
        if (installed) {
          const checkedAt = iso(now());
          await records.putRouter({ ...installed, clusters: checks.map((c) => ({ name: c.cluster, reachable: c.reachable, allowed: c.allowed, missing: c.missing ?? [], ...(c.reason ? { reason: c.reason } : {}), ...(c.via ? { via: c.via } : {}), ...(c.proxy ? { proxy: c.proxy } : {}), checkedAt })) });
        }
        // An onboarding stops on its candidate's cluster when the router may not use it.
        const own = kubernetes && checks.find((c) => c.cluster === kubernetes.cluster);
        if (own && !own.allowed) {
          throw new Error(`cluster ${own.cluster}: ${own.missing?.length ? `the router may not ${own.missing.join('; ')}: apply dormeto-kubernetes-<version>.yaml of the release (the ClusterRole and its binding to the group dormeto:router): https://dormeto.com/organization-access.html#kubernetes` : own.reason ?? 'not allowed'}`);
        }
        const text = (c: (typeof checks)[number]) => `cluster ${c.cluster}: ${!c.reachable ? `unreachable (${c.reason})` : c.allowed ? 'reachable, every right' : `missing ${c.missing?.length ? c.missing.join('; ') : c.reason}`}`;
        return { status: 'done', detail: checks.map(text).join('; ') };
      }
      case 'upgrade':
        return upgradeGoogleRouter(op);
      case 'verify router': {
        const info = await invokeRouter(op, 'controller', { action: 'router' });
        return { status: 'done', detail: `router ${info?.router?.version} build ${info?.router?.build}` };
      }
      case 'mark uninstalling': {
        const installed = await records.getRouter(op.target.account!, op.target.region!);
        if (installed && !installed.uninstalling) await records.putRouter({ ...installed, uninstalling: true });
        return { status: 'done' };
      }
      case 'check empty': {
        // Operations still running on the router (onboardings that found it before the mark) finish first.
        if ((await records.slotHolders(`${op.target.account}#${op.target.region}`)).length) throw new Busy('operations are still running on the router');
        let listed;
        try {
          listed = await invokeRouter(op, 'controller', { action: 'list' });
        } catch (err) {
          // A controller deleted by an earlier attempt of this uninstall: nothing left to offboard.
          if ((err as Error).name !== 'ResourceNotFoundException') throw err;
          return { status: 'done', detail: 'controller already deleted' };
        }
        const count = (listed?.workloads ?? []).length;
        if (count) throw new Error(`router ${(op.context.router as RouterRef).name} still has ${count} workload${count === 1 ? '' : 's'}: offboard ${count === 1 ? 'it' : 'them'} first`);
        return { status: 'done' };
      }
      case 'remove access entries': {
        const routerRoles = await routerRolesOf(op);
        let results;
        try {
          results = await removeClusterAccess((await access(op)).eks, { routerRoles });
        } catch (err) {
          if (!(err instanceof ClusterAccessDenied)) throw err;
          const names = routerRoles.map((arn) => arn.split('/').at(-1)).join(', ');
          return { status: 'skipped', detail: `${err.message}; remove the access entries of the router's roles (${names}) from the region's clusters by hand` };
        }
        if (!results.length) return { status: 'skipped', detail: 'no EKS cluster in the account and region' };
        return { status: results.some((r) => r.status === 'done') ? 'done' : 'skipped', detail: results.map((r) => r.detail).join('; ') };
      }
      case 'remove kubernetes proxies': {
        // Those recorded, and those of the region's clusters without a record (one lost), by the name rule and their tag.
        const recorded = (await records.getRouter(op.target.account!, op.target.region!))?.proxies ?? [];
        const { kubeProxies } = await access(op);
        const { blueprint } = await filledBlueprint(op);
        const proxies = [...recorded, ...(blueprint.kubeProxy ? await unrecordedKubernetesProxies(kubeProxies, { kubeProxy: blueprint.kubeProxy, recorded }) : [])];
        if (!proxies.length) return { status: 'skipped' };
        let result;
        try {
          result = await removeKubernetesProxies(kubeProxies, proxies, { now: now() });
        } catch (err) {
          // What is left stays recorded: the next uninstall goes on with it.
          const left = proxiesOf(err);
          if (left) await saveProxies(op, left);
          throw err;
        }
        await saveProxies(op, result.remaining);
        if (result.status === 'wait') return { status: 'wait', seconds: RELEASE_WAIT_S, detail: result.detail, changed: true };
        return { status: 'done', detail: result.detail };
      }
      case 'unregister router':
        await records.deleteRouter(op.target.account!, op.target.region!);
        return { status: 'done' };
      case 'locate': {
        const router = await routerOf(op);
        if (!router) throw new Error(`no router in ${op.target.account}/${op.target.region}`);
        op.context.router = router;
        if (onGoogle(op.target)) return googleLocate(op);
        const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.target.workloadId });
        // Refused before waking it: the onboarder only offboards what the manager onboarded.
        if (status?.source === 'terraform') throw new Error(`workload ${op.target.workloadId} was written in Terraform: remove its workload module instead`);
        const ruleArn = status?.rules?.[0]?.arn as string | undefined;
        op.context.targetGroupArn = status?.targetGroupArn;
        // A standalone workload's resource: its candidate's id (no target group, no rule).
        if (status?.kind === 'standalone') op.context.resourceArn = status.resourceArn;
        // Its resource deleted or untagged: nothing to wake; the router offboards it whatever its state.
        if (status?.kind === 'standalone' && status.resourceMissing === true) op.context.resourceMissing = true;
        op.context.loadBalancerArn = ruleArn ? loadBalancerOfRule(ruleArn) : null;
        op.context.wakeTimeoutSeconds = status?.settings?.wakeTimeoutSeconds ?? 600;
        // The name people see (routers 0.20.0 and later), for the operation's title.
        op.context.name = status?.name ?? op.target.workloadId;
        op.context.state = status?.state;
        locatedBackends(op, status?.backends);
        return { status: 'done', detail: `${op.context.name} ${status?.state}${op.context.resourceMissing ? ', its resource missing' : ''}` };
      }
      case 'lock load balancer': {
        // A Google Cloud load balancer is its URL map (an offboarding's, from the router's status).
        if (op.target.resourceArn || op.context.resourceArn || op.target.resource || op.context.resource) return { status: 'skipped', detail: 'a standalone workload: no load balancer to lock' };
        const lb = op.target.urlMap ?? (op.context.urlMap as string | undefined) ?? op.target.loadBalancerArn ?? (op.context.loadBalancerArn as string | null);
        if (!lb) return { status: 'skipped', detail: 'no rule left: no load balancer to lock' };
        return lock(op, `LB#${lb}`, 'load balancer');
      }
      case 'slot': {
        const key = `${op.target.account}#${op.target.region}`;
        if (!(await records.acquireSlot(key, op.id, SLOTS, LOCK_LEASE))) {
          await records.releaseSlot(ORG_SLOT, op.id);
          op.holds.slots = op.holds.slots.filter((k) => k !== ORG_SLOT);
          throw new SlotBusy(`${SLOTS} operations already run in ${op.target.account}/${op.target.region}`);
        }
        if (!op.holds.slots.includes(key)) op.holds.slots.push(key);
        // An uninstall marked after this operation found the router: stop (it waits for the slots to be released).
        const current = await routerOf(op);
        if (current?.uninstalling) throw new Error(`router ${current.name} is being uninstalled`);
        return { status: 'done' };
      }
      case 'preview': {
        const preview = await previewOf(op);
        if (!preview.ok) throw new Error((preview.problems ?? ['refused']).join('; '));
        return { status: 'done', detail: `${preview.name} (${preview.workloadId})` };
      }
      case 'tag': return tag(op);
      case 'untag': return untagOffboarded(op);
      case 'onboard': {
        if (onGoogle(op.target)) return googleOnboard(op);
        // An operation started by a manager that did not keep the preview's id yet: ask again.
        if (!op.context.workloadId) await previewOf(op);
        if (op.target.resourceArn) {
          const done = await invokeRouter(op, 'onboarder', { action: 'onboard', ...standalonePayload(op), by: op.by });
          return { status: 'done', detail: (done?.steps ?? []).filter((x: { status: string }) => x.status === 'done').map((x: { name: string }) => x.name).join(', ') };
        }
        const kubernetes = await kubernetesOf(op);
        const result = await invokeRouter(op, 'onboarder', {
          action: 'onboard', workloadId: op.context.workloadId, targetGroupArn: op.target.targetGroupArn, name: op.context.name,
          settings: op.input.settings ?? {}, databases: op.input.databases ?? [], ...(op.input.tags ? { tags: op.input.tags } : {}), by: op.by, ...(kubernetes ? { kubernetes } : {}),
        });
        op.context.wakerTargetGroupArn = result?.workload?.wakerTargetGroupArn;
        return { status: 'done', detail: (result?.steps ?? []).filter((x: { status: string }) => x.status === 'done').map((x: { name: string }) => x.name).join(', ') };
      }
      case 'verify': {
        if (onGoogle(op.target)) return googleVerify(op);
        if (!op.context.workloadId) await previewOf(op);
        if (op.target.resourceArn) return standaloneVerify(op);
        const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.context.workloadId });
        if (status?.route !== 'app' || (status?.issues ?? []).length) throw new Error(`route ${status?.route}${status?.issues?.length ? `, issues: ${status.issues.join('; ')}` : ''}`);
        // Not FAILED either, as on Google Cloud (googleVerify): the router keeps it, the operation fails here.
        if (status.state === 'FAILED') throw new Error(`${op.context.name} FAILED`);
        return { status: 'done', detail: `${op.context.name} ${status.state}, route app${await reported(op)}` };
      }
      case 'pause': {
        if (op.context.resourceMissing) return { status: 'skipped', detail: 'its resource is missing: nothing to wake' };
        if (forcedDown(op)) return { status: 'skipped', detail: notWoken(op) };
        const result = await invokeRouter(op, 'controller', { action: 'pause', workloadId: op.target.workloadId, by: op.by, reason: 'offboarding', keepAsleep: false });
        return { status: 'done', ...(result?.woken?.length ? { detail: 'woken' } : {}) };
      }
      case 'wait awake': {
        if (op.context.resourceMissing) return { status: 'skipped', detail: 'its resource is missing: nothing to wake' };
        if (forcedDown(op)) return { status: 'skipped', detail: notWoken(op) };
        const status = await invokeRouter(op, 'controller', { action: 'status', workloadId: op.target.workloadId });
        if (status?.state === 'AWAKE') return { status: 'done' };
        const started = Date.parse((op.steps[op.cursor]!.startedAt) ?? iso(now()));
        if (now() - started > Number(op.context.wakeTimeoutSeconds ?? 600) * 1000 + WAKE_GRACE) throw new Error(`still ${status?.state} after the wake timeout; ${FORCE_ADVICE}`);
        return { status: 'wait', seconds: 15, detail: status?.state };
      }
      case 'offboard': {
        if (onGoogle(op.target)) return googleOffboard(op);
        let result;
        try {
          result = await invokeRouter(op, 'onboarder', { action: 'offboard', workloadId: op.target.workloadId, by: op.by, ...forceOf(op) });
        } catch (err) {
          // A router from before the forced offboarding never reads `force`: it answers what it answers without it.
          if (op.input.force === true && UNFORCED.test((err as Error).message)) throw new Error(`router ${op.target.router} is older than ${FORCE_AND_FALLBACKS_ROUTER}: upgrade it to offboard with force`);
          throw err;
        }
        return { status: 'done', detail: offboarded(op, result) };
      }
      case 'pause workloads': return pauseExcluded(op);
      case 'resume workloads': return resumeExcluded(op);
      case 'candidate':
        if (op.type === 'onboard' && !op.context.workloadId) await previewOf(op);
        return op.type === 'onboard'
          ? updateCandidate(op, (c) => {
            const { reason: _r, ...rest } = c;
            return { ...rest, eligibility: 'managed', workloadId: String(op.context.workloadId) };
          })
          : updateCandidate(op, (c) => {
            const { workloadId: _w, ...rest } = c;
            return { ...rest, eligibility: 'eligible' };
          });
      default:
        throw new Error(`unknown step: ${name}`);
    }
  }

  // --- Workflow tasks --------------------------------------------------------------------------------------------------

  async function finish(op: Operation, status: 'succeeded' | 'failed', error?: string) {
    // A connect or disconnect that failed: its error on the connection, so that the next runs show it and wait before
    // trying again (R5c review I5).
    if (status === 'failed' && (op.type === 'connect-account' || op.type === 'disconnect-account') && deps.discovery) {
      const current = await deps.discovery.getConnection(op.target.account!).catch(() => null);
      const regions = [...new Set([...(current?.regions ?? []), ...regionsOf(op)])].sort();
      await deps.discovery.putConnection({ connectedAt: iso(now()), status: 'connecting', ...current, account: op.target.account!, regions, lastError: error ?? 'failed', failedAt: iso(now()) })
        .catch((err) => deps.log.warn('ConnectionNotUpdated', { account: op.target.account, error: (err as Error).message }));
    }
    for (const key of op.holds.locks) await records.releaseLock(key, op.id);
    for (const key of op.holds.slots) await records.releaseSlot(key, op.id);
    await records.releaseActive(op.activeKey, op.id);
    op.holds = { locks: [], slots: [] };
    op.status = status;
    op.finishedAt = iso(now());
    op.updatedAt = op.finishedAt;
    if (error) op.error = error;
    await records.putOperation(op);
    deps.log[status === 'succeeded' ? 'info' : 'warn']('OperationFinished', { id: op.id, type: op.type, status, ...(error ? { error } : {}) });
  }

  // Runs the current step: done (the next step follows at once), pending or waiting (come back later), or failed.
  async function next(id: string): Promise<{ done: boolean; status?: 'succeeded' | 'failed'; waitSeconds?: number }> {
    const op = await records.getOperation(id);
    if (!op) throw new Error(`unknown operation: ${id}`);
    if (op.status !== 'running') return { done: true, status: op.status };
    const step = op.steps[op.cursor];
    if (!step) {
      await finish(op, 'succeeded');
      return { done: true, status: 'succeeded' };
    }
    // Leases of what it holds are renewed at each step: a long wait never lets another operation in.
    for (const key of op.holds.locks) await records.acquireLock(key, op.id, LOCK_LEASE);
    for (const key of op.holds.slots) await records.acquireSlot(key, op.id, slotMax(key), LOCK_LEASE);
    step.status = 'running';
    step.startedAt ??= iso(now());
    step.attempts = (step.attempts ?? 0) + 1;
    op.updatedAt = iso(now());
    try {
      if (!op.holds.slots.includes(ORG_SLOT)) {
        if (!(await records.acquireSlot(ORG_SLOT, op.id, ORG_SLOTS, LOCK_LEASE))) throw new SlotBusy(`${ORG_SLOTS} operations already run across the organization: waiting for one to end`);
        op.holds.slots.push(ORG_SLOT);
      }
      const outcome = await run(op, step.name);
      if (outcome.status === 'pending' || outcome.status === 'wait') {
        if (outcome.changed) step.changed = true;
        if (outcome.detail) step.detail = outcome.detail;
        if (outcome.status === 'pending' && now() - Date.parse(step.startedAt) > PENDING_MAX) {
          throw new Error(`still pending after ${PENDING_MAX / MINUTE} minutes${outcome.detail ? ` (${outcome.detail})` : ''}`);
        }
        await records.putOperation(op);
        return { done: false, waitSeconds: outcome.status === 'wait' ? outcome.seconds : 5 };
      }
      step.status = step.changed || outcome.status === 'done' ? 'done' : 'skipped';
      // A step's detail is what it ended with: one ended without any keeps none of what it waited on ("wait awake: WAKING").
      if (outcome.detail) step.detail = outcome.detail;
      else delete step.detail;
      step.finishedAt = iso(now());
      op.cursor += 1;
      if (op.cursor >= op.steps.length) {
        await finish(op, 'succeeded');
        return { done: true, status: 'succeeded' };
      }
      await records.putOperation(op);
      return { done: false, waitSeconds: 0 };
    } catch (err) {
      const waited = now() - Date.parse(step.startedAt);
      if (err instanceof SlotBusy && now() - Date.parse(op.createdAt) <= SLOT_WAIT_MAX) {
        step.detail = err.message;
        await records.putOperation(op);
        return { done: false, waitSeconds: slotWait(step.attempts) };
      }
      if (err instanceof Busy && waited <= BUSY_MAX) {
        step.detail = err.message;
        await records.putOperation(op);
        return { done: false, waitSeconds: 10 };
      }
      if ((err instanceof RetryLater || TRANSIENT.has((err as Error).name)) && (step.retries ?? 0) < RETRY_MAX) {
        step.retries = (step.retries ?? 0) + 1;
        step.detail = (err as Error).message;
        await records.putOperation(op);
        return { done: false, waitSeconds: err instanceof RetryLater ? err.seconds : 10 };
      }
      const failure = err instanceof SlotBusy ? `waited more than ${SLOT_WAIT_MAX / 60 / MINUTE} hours for a slot: ${err.message}`
        : err instanceof Busy ? `${err.message} since more than ${BUSY_MAX / MINUTE} minutes` : (err as Error).message;
      const paused = op.type === 'offboard' && PAUSED_STEPS.includes(step.name) ? await offboardingPause(op) : null;
      const message = paused ? `${failure}; ${pausedText(paused)}` : failure;
      step.status = 'failed';
      step.detail = message;
      step.finishedAt = iso(now());
      await finish(op, 'failed', `${step.name}: ${message}`);
      return { done: true, status: 'failed' };
    }
  }

  // The workflow failed outside a step (a task timeout, a Lambda error): release and record. A Google Cloud onboarding
  // keeps the tag bindings it made (the router may have onboarded it), said with the error.
  async function fail(id: string, error: string) {
    const op = await records.getOperation(id);
    if (!op || op.status !== 'running') return;
    const kept = op.type === 'onboard' && onGoogle(op.target) ? (op.context.tagged ?? []) as TagTarget[] : [];
    const said = kept.length ? `${error}; the tag bindings it made are kept: ${labelsOf(kept)}` : error;
    const step = op.steps[op.cursor];
    if (step && step.status === 'running') {
      step.status = 'failed';
      step.detail = said;
    }
    await finish(op, 'failed', said);
  }

  // The connections decided by a discovery run (packaging design §5): an operation per account, none for an account with
  // one running, nor a connect where the last check found no command role (as onboardings are refused, R5a).
  async function connections({ connect, disconnect }: { connect: { account: string; regions: string[] }[]; disconnect: string[] }, by: string) {
    const created: string[] = [];
    const skipped: { account: string; reason: string }[] = [];
    const start = async (type: WorkflowType, input: { account: string; regions: string[] }) => {
      try {
        created.push((await create(type, input, by)).id);
      } catch (err) {
        if (!(err instanceof Conflict)) throw err;
        skipped.push({ account: input.account, reason: 'another operation runs on this account' });
      }
    };
    for (const c of connect) {
      const command = (await deps.discovery?.getAccountScan(c.account))?.access?.command;
      if (command && !command.ok) {
        skipped.push({ account: c.account, reason: `no command role: ${command.reason}` });
        continue;
      }
      await start('connect-account', c);
    }
    for (const account of disconnect) await start('disconnect-account', { account, regions: [] });
    return { created, skipped };
  }

  return { create, next, fail, connections };
}

export type Engine = ReturnType<typeof createEngine>;
