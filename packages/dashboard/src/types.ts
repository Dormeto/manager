import type { Cloud } from '@dormeto/fleet/clouds';
import type { Defaults } from './defaults';
// Shapes returned by the manager API (router controller actions).
export interface Settings {
  waitSeconds: number;
  idleMinutes: number;
  drainSeconds: number;
  wakeTimeoutSeconds: number;
  maxHolders: number;
  failedRetrySeconds?: number; // routers 0.37.0 and later
}

// A standalone workload's idle signals (vision standalone workloads design §4; routers 0.42.0): CPU in percent, network
// bytes in and out a minute, one custom metric (CloudWatch's, or Cloud Monitoring's on Google Cloud), each under its threshold to be idle, or 'off'.
export interface AwsIdleMetric { namespace: string; name: string; dimensions: Record<string, string> | Record<string, string>[]; statistic: 'Maximum' | 'Average' | 'Sum'; below: number }
// Google Cloud's (plan 5): a Cloud Monitoring metric type, an optional filter (${resource} the resource's name), its aligner.
export interface GoogleIdleMetric { type: string; filter?: string; aligner: 'ALIGN_MAX' | 'ALIGN_MEAN' | 'ALIGN_SUM'; below: number }
export type IdleMetric = AwsIdleMetric | GoogleIdleMetric;
export const isGoogleMetric = (m: IdleMetric): m is GoogleIdleMetric => 'type' in m;
// A workload's settings as the API answers them: an HTTP workload's have the waker's, a standalone one's only its kind's five
// (the review's M9): the waker's are optional here.
export type WaitKey = 'waitSeconds' | 'drainSeconds' | 'maxHolders';
export type WorkloadSettings = Omit<Settings, WaitKey> & Partial<Pick<Settings, WaitKey>> & IdleSettings;

export interface IdleSettings {
  idleCpuPercent?: number | 'off';
  idleNetworkBytes?: number | 'off';
  idleMetric?: IdleMetric | 'off';
}
export type IdleKey = keyof IdleSettings;
// A signal of a standalone workload's status (its `idle`): its threshold, its last value, since when every point is under it
// (null: not under now), whether it applies (and why not), and the level its threshold comes from.
export interface IdleSignal { signal: 'cpu' | 'network' | 'metric'; below: number | null; value: number | null; underSince: string | null; applies: boolean; reason?: string; from?: Level }

// Settings at scale (routers 0.37.0): the level each setting comes from, and the workload's type.
// fixed: a value Google Cloud imposes whatever the levels say (a Google Cloud router's, routers 0.40.0).
export type Level = 'workload' | 'type' | 'router' | 'organization' | 'default' | 'fixed';
export type SettingsFrom = Partial<Record<keyof Settings | 'wakeMode' | IdleKey, Level>>;
export interface WorkloadType { name: string | null; from: 'workload' | 'tags' | 'backends' | null; missing?: string }

// A pause of a workload or of its router (router management); exclusionId when a manual exclusion paused it.
export interface Pause {
  scope: 'workload' | 'router';
  by: string;
  at: string;
  reason: string;
  until: string | null;
  keepAsleep: boolean;
  exclusionId?: string;
}

import type { Failure, Fallback } from './failures';
import type { JoinFrom, JoinLevel, NextEvent, Schedule } from './schedule';
import type { Energy, FleetEnergy } from './energy';

// A description (Markdown, up to 4,000 characters) of a router or a workload, with who wrote it and when (manager 0.19.0).
export interface DescriptionInfo { text: string; by: string; at: string }

// EC2 hibernation (router 0.32.0 and later): the value a workload gets, from which level, and its instances. `unknown`: the
// router has a manager settings URL but has read no value yet (or every read failed): off, from the manager, until it has.
export interface Hibernation {
  hibernate: boolean;
  from: 'workload' | 'fallback-types' | 'router' | 'manager' | 'default';
  unknown?: true;
  workload: boolean | null;
  router: boolean | null;
  manager: { hibernate: boolean | null; readAt: string | null; error: string | null } | null;
  instances: { id: string; configured: boolean; hibernated: boolean }[] | null;
  freshBoot: boolean;
}
// What a router last read of the manager's settings (url null: it reads none).
// `joinMinutes` (joined windows): router 0.36.0 and later, null when the organization sets none.
export interface ManagerSettings { url: string | null; hibernate: boolean | null; joinMinutes?: number | null; defaults?: Defaults; types?: { name: string }[]; readAt: string | null; error: string | null }
export interface WorkloadDefaults { hibernate: boolean; joinMinutes?: number | null; endedWindowDays?: number | null; defaults?: Defaults; updatedAt: string | null; updatedBy: string | null; error?: string }

export interface WorkloadSummary {
  router: string;
  workloadId: string;
  // A standalone workload (routers 0.42.0): its kind and resource, no URL nor wake mode; absent: an HTTP one.
  kind?: 'standalone';
  resourceArn?: string;
  resource?: string; // a Google Cloud standalone workload's path (plan 5)
  resourceMissing?: true; // its resource deleted or its dormeto:workload tag removed
  account?: string; // the router's account (from its summary), or its Google Cloud project
  cloud?: Cloud; // manager 0.24.0: the account's cloud (absent before: AWS)
  name?: string; // routers 0.20.0 and later: for people, the id otherwise
  // R11: Dormeto's own tags (absent for routers before 0.30.0) and what the caller's grants allow.
  tags?: Record<string, string>;
  can?: { wake: boolean; nap: boolean };
  scheduled?: boolean; // R12: has a schedule (routers 0.31.0 and later)
  hibernated?: true; // asleep with hibernated instances (routers 0.32.0 and later)
  summary?: string; // the description's first line (manager 0.19.0), when it has one
  state: string;
  url?: string | null; // absent on a standalone workload
  wakeMode?: string; // absent when its router's row has none (the fleet's workloadOf drops it), as wakeCount
  wakeCount?: number;
  awakeSince: string | null;
  wakeStartedAt: string | null;
  failedAt: string | null;
  // Routers 0.25.0 (R7a): the last failure until a successful wake, the failures in a row, the next attempt, fallback types.
  failure?: Failure | null;
  consecutiveFailures?: number;
  nextAttemptAt?: string | null;
  fallbacks?: Fallback[];
  updatedAt: string | null;
  pendingWake: boolean;
  backends?: string[]; // the kinds of its backends, databases last (routers 0.23.3 and later)
  idleHours7d?: number; // hours without any request over the last 7 days, and the requests (from discovery)
  requests7d?: number | null;
  idleReadAt?: string; // when discovery read them (absent from an earlier API)
  states7d?: StatesWeek; // seconds in each state over the last 7 days, from the history (asked with states=1)
  costs?: Costs; // its savings over the last 30 days (asked with states=1, in a manager with prices)
  energy?: Energy; // with its costs: the energy its naps did not use, as the API estimates it
  pauses?: Pause[]; // routers 0.16 and later
  stats7d: { ignored?: number; deferred?: number; wakes: number } | null; // a standalone workload's: its wakes only
  // A standalone workload's: idleMinutes, wakeTimeoutSeconds and its idle signals only.
  settings: WorkloadSettings;
  settingsFrom?: SettingsFrom;
  type?: string;
}

// Seconds in each state over a period of 7 days (UNKNOWN: without history).
export interface StatesWeek { from: string; to: string; totals: Record<string, number> }

// What a nap stopped (router 0.27.0), as the savings price it.
export type StoppedItem =
  | { kind: 'ec2'; type: string; count: number; os: string; spot?: true }
  | { kind: 'fargate'; vcpu: number; memoryGb: number; count: number; arch: string; os: string; spot?: true }
  | { kind: 'rds'; class: string; engine: string; multiAz: boolean }
  | { kind: 'aurora-serverless'; engine: string; acu: number }
  // Pods on EC2 nodes (router 0.29.0, R10.5).
  | { kind: 'k8s-pods'; count: number; cpu: number; memoryGb: number; nodeType: string | null; os: string; spot?: true; autoscaled: boolean; allocatable: { cpu: number; memoryGb: number } }
  // Google Cloud (router 0.40.0): VMs of one machine type in a zone, a Cloud SQL instance in a region.
  | { kind: 'gce'; machineType: string; family: string; vcpus: number; memoryGb: number; count: number; os: 'Linux' | 'Windows'; spot?: true; suspended?: true; zone: string }
  | { kind: 'cloudsql'; tier: string; engine: 'postgres' | 'mysql' | 'sqlserver'; edition: 'enterprise' | 'enterprise-plus'; ha: boolean; region: string; vcpus?: number; memoryGb?: number }
  | { kind: 'unknown'; backend: string; reason: string };

// A workload's savings over the last 30 days (the API, with its states): what its naps saved, the share of its time with
// history asleep within the baseline, its last nap's items at their hourly list prices (null: not priced).
export interface Costs {
  baseline: { kind: 'always' } | { kind: 'business-hours'; timeZone: string };
  from: string;
  to: string;
  napAt: string | null;
  savedShare: number | null;
  items: { item: StoppedItem; hourly: number | null }[];
  saved: { usd: number; hours: number; unpricedHours: number };
  discounts?: Discounts; // when one is set (R9.5)
}
// Percentages off the list prices for commitments (R9.5): compute (EC2, Fargate), databases (RDS, Aurora).
export interface Discounts { compute: number; databases: number }
export interface SavingsSettings extends Discounts { updatedAt: string | null; updatedBy: string | null }

// All the workloads the caller sees (GET /api/workloads/states): their seconds in each state over 7 days and their
// savings, from each workload's figures kept cacheMinutes.
export interface FleetStates {
  workloads: number;
  computedAt: string;
  cacheMinutes: number;
  states7d: StatesWeek;
  costs?: { baseline: Costs['baseline']; saved: Costs['saved']; hourly: number | null; monthly: number | null; priced: number; discounts?: Discounts };
  energy?: FleetEnergy; // with its costs: the energy the naps did not use, as the API estimates it (the Overview)
}

export interface Counts {
  ignored: Record<string, number>;
  deferred: Record<string, number>;
  wakes: Record<string, number>;
}

export interface Backend {
  kind: string;
  id: string;
  status: string | null; // null on a Google Cloud backend
  // A Kubernetes workload (router 0.29.0): its cluster, recorded replicas, KEDA and how the waker is switched in.
  cluster?: string;
  replicas?: number;
  keda?: boolean;
  switch?: string;
  min?: number;
  max?: number;
  desired?: number;
  companion?: boolean;
  warmPool?: { state: string; size: number; reuseOnScaleIn: boolean } | null;
}

export interface Rule {
  name: string;
  level: string;
  conditions: Record<string, unknown>;
  invalid?: string;
  from?: string; // a wake rule's level (routers 0.37.0)
  terraform?: true; // a router's own rule, from its Terraform (routers 0.37.0)
}

export interface WorkloadStatus {
  workloadId: string;
  // A standalone workload (routers 0.42.0): its resource, its idle signals and its missing resource; it has no route, rule,
  // target, waker, request or waiting page (those fields are absent on it).
  kind?: 'standalone';
  resourceArn?: string;
  resource?: string; // a Google Cloud standalone workload's path (plan 5)
  resourceMissing?: true;
  idle?: IdleSignal[];
  name?: string; // routers 0.20.0 and later
  tags?: Record<string, string>; // R11: absent for routers before 0.30.0
  can?: { wake: boolean; nap: boolean }; // R11: what the caller's grants allow
  schedule?: Schedule | null; // R12: absent for routers before 0.31.0, null when none
  next?: NextEvent[];
  maintenanceDue?: string | null;
  // Joined windows (routers 0.36.0 and later): the value in force, its level, and what removing the workload's own would give.
  joinMinutes?: number;
  joinFrom?: JoinFrom;
  joinInherited?: JoinLevel;
  hibernation?: Hibernation; // routers 0.32.0 and later
  hibernated?: true;
  description?: DescriptionInfo | null; // manager 0.19.0: null when none, absent when it could not be read
  url?: string | null; // from its summary (manager 0.2 and later)
  router: { version: string; build: string };
  state: string;
  updatedAt: string | null;
  awakeSince: string | null;
  wakeStartedAt: string | null;
  failedAt: string | null;
  failure?: Failure | null; // routers 0.25.0 (R7a)
  consecutiveFailures?: number;
  nextAttemptAt?: string | null;
  fallbacks?: Fallback[];
  // The types its instances or VMs are tried with when their own has no capacity, in order (routers 0.46.0); absent with none.
  fallbackInstanceTypes?: string[];
  wakeCount: number;
  holders: number;
  pendingWake: boolean;
  pauses?: Pause[];
  targetGroupArn?: string; // AWS
  // Google Cloud (routers 0.40.0): its backend services and URL map as resource paths, and its load balancer, instead of a target group.
  backendService?: string;
  wakerBackendService?: string;
  urlMap?: string;
  lb?: { kind: string; region?: string };
  // What its backend service's request logs were before the CLI's onboarding turned them on (dormeto gcp workloads onboard
  // --request-logs): only the CLI sets them back, so only the CLI offboards it.
  requestLogs?: { before?: { enable: boolean; sampleRate: number } };
  source?: 'terraform' | 'manager' | 'cli'; // routers 0.18.2 and later; cli: a Google Cloud workload
  cloud?: Cloud;
  account?: string; // the manager's: where the workload is (the ARNs of its backends and targets), or its Google Cloud project
  region?: string;
  states7d?: StatesWeek; // the manager's: as on its Workloads row
  costs?: Costs;
  energy?: Energy;
  idleHours7d?: number;
  requests7d?: number | null;
  idleReadAt?: string;
  drift?: { at: string; kind: string; detail: string; by: string }[]; // repairs of what onboarding added, newest first
  lastRequestAt: string | null;
  nap: { eligibleAt: string; latestAt: string; inSeconds: number } | null;
  route: string; // over all the rules: app, waker, mixed, unknown
  rules?: { arn: string; priority: string | null; conditions: string; route: string; issue?: string }[];
  issues?: string[]; // rules forwarding to the target group that the router cannot switch: no nap while any
  backends: Backend[];
  ignoredTargets: { id: string; reason: string }[];
  recommendations: { backend: string; message: string }[];
  targets: { id: string; state: string }[];
  settings: WorkloadSettings;
  stats: { days: number; since: string; today: Counts; total: Counts } | { error: string } | null;
  ipLists: { name: string; action: string; url?: string; entries: number; fetchedAt: string | null; error?: string }[];
  wakeMode: string;
  wakeRules: Rule[];
  noWakeRules: Rule[];
  settingsFrom?: SettingsFrom; // routers 0.37.0 and later
  type?: WorkloadType;
}

export interface Problem {
  level: 'warning' | 'error';
  code?: string; // routers 0.24.0
  text: string;
}

// Health alarms (R6a): the watchdog's open alarms, and where the alert topic sends them.
export interface AlarmInfo {
  id: string;
  kind: 'router' | 'list' | 'workload';
  name: string;
  account?: string;
  region?: string;
  // A failed wake (R7b): the workload's router, as the Routers view names it, and its id.
  router?: string;
  workloadId?: string;
  level: 'warning' | 'error';
  since: string;
  problems: (Problem & { code: string; since: string; hint?: string })[];
}
// The manager's IP lists (R6b): its catalog, with what the list function last did for each list.
export interface IpListRow {
  name: string;
  url: string;
  action: 'defer' | 'ignore';
  refreshHours: number;
  version?: string;
  entries?: number;
  dropped?: number;
  fetchedAt?: string;
  lastAttemptAt?: string;
  error?: string;
}
export interface IpListsInfo { catalog: string | null; lists: IpListRow[] }

export interface AlertsInfo {
  alarms: AlarmInfo[];
  notifications: { topicArn: string; confirmed: number; pending: number; endpoints?: { protocol: string; endpoint: string; pending: boolean }[] } | null;
}

// One row of the Routers view (health, pauses and workload states from routers 0.16 and later).
export interface RouterInfo {
  name: string;
  region: string;
  account?: string; // the AWS account or the Google Cloud project
  cloud?: Cloud; // manager 0.24.0 (absent before: AWS)
  clusters?: ClusterCheck[];
  reporting?: boolean; // its state comes from its events (router 0.21.0 and later with the manager's bus)
  checkedAt?: string;
  source?: 'terraform' | 'manager' | 'cli'; // cli: a Google Cloud router
  version?: string | null;
  build?: string | null;
  workloads?: number;
  error?: string;
  // A Google Cloud router the manager can't use (manager 0.24.0): why, as the API refused the call; its error says the command.
  refusal?: 'no_access' | 'router_too_old' | 'router_unknown';
  checkSchedule?: string | null;
  lastScheduledCheckAt?: string | null;
  health?: { status: 'ok' | 'warning' | 'error'; problems: Problem[] };
  pauses?: Pause[];
  workloadStates?: Record<string, number>;
  paused?: number;
  lastActivityAt?: string | null;
  operation?: { id: string; type: RouterOperationType }; // the install, upgrade or uninstall running on it
  upgrade?: RouterUpgrade; // a Google Cloud router's, absent when it did not answer
  summary?: string; // the description's first line (manager 0.19.0), when it has one
}

// Whether the manager upgrades a Google Cloud router, as the API decided it (the fleet's googleUpgrade): to which version, or
// why not (no-release, up-to-date, too-old, own-image, upgrade-not-granted, access-change) with a sentence that ends with the
// CLI's command (none for a router up to date); `last` is the router's last upgrade. The dashboard reads it, and decides nothing.
export interface RouterUpgrade { possible: boolean; to?: string; reason?: string; text?: string; last?: unknown }

export type RouterOperationType = 'install-router' | 'upgrade-router' | 'uninstall-router';

export interface Configured<T> {
  value: T;
  source: 'terraform' | 'manager' | 'cli'; // cli: a Google Cloud router's, set by `dormeto gcp routers install`
}

// GET /api/routers/{name}: the router action.
// An EKS cluster of a router's account and region, as the router's last check found it (R10.5).
export interface ClusterCheck { name: string; reachable: boolean; allowed: boolean; missing: string[]; reason?: string; via?: 'direct' | 'proxy'; proxy?: { name: string; version: string | null }; checkedAt: string }

export interface RouterDetails {
  name: string;
  region: string;
  cloud?: Cloud;
  account?: string;
  clusters?: ClusterCheck[];
  upgrade?: RouterUpgrade; // a Google Cloud router's
  router: { name: string; version: string; build: string };
  configuration: {
    checkSchedule: Configured<string | null>;
    ipLists: Configured<{ name: string; url: string; action: string; refreshHours: number }[]>;
    // The manager's lists (routers 0.24.0 with a catalog).
    ipListsCatalog?: Configured<{ url: string; lists: { name: string; action: string; refreshHours: number }[] }>;
    noWakeRules: Configured<Rule[]>;
    metrics: Configured<boolean | null>;
  };
  pauses: Pause[];
  settings?: { hibernate: boolean | null; joinMinutes?: number | null; defaults?: Defaults; by: string | null; at: string | null }; // routers 0.32.0 and later, joinMinutes 0.36.0, defaults 0.37.0
  description?: DescriptionInfo | null; // manager 0.19.0: null when none, absent when it could not be read
  managerSettings?: ManagerSettings;
  workloads: { total: number; byState: Record<string, number>; paused: number; lastActivityAt: string | null };
  health: {
    status: 'ok' | 'warning' | 'error';
    problems: Problem[];
    checkSchedule: string | null;
    lastScheduledCheckAt: string | null;
    lambda: { error?: string; controller?: { errors: number; throttles: number }; waker?: { errors: number; throttles: number; peakConcurrency: number } };
    queues: { error?: string; check?: number; controller?: number };
    ipLists: { name: string; entries: number; fetchedAt: string | null; error?: string; source?: 'terraform' | 'manager'; pending?: boolean }[];
    concurrency?: { limit?: number; needed?: number; worstCase?: number; error?: string } | null;
  };
}

// resource: a standalone candidate's (its ARN).
export type ExclusionKind = 'target-group' | 'load-balancer' | 'account' | 'resource';

export interface ExclusionTarget {
  kind: ExclusionKind;
  arn?: string; // AWS
  path?: string; // Google Cloud: a backend service's or a URL map's
  account: string;
  region?: string;
  name: string;
}

export interface Exclusion {
  id: string;
  target: ExclusionTarget;
  reason: string;
  by: string;
  at: string;
  expiresAt?: string;
  paused?: { router: string; workloadId: string; account?: string; region?: string; name?: string }[]; // name: from its summary
  expired?: boolean;
  liftedAt?: string;
  lifting?: boolean; // lifted, some workloads not resumed yet: Lift again retries
}

// Operations (onboarding, R4b): run by the workflow, step by step.
// update-manager: a request of the Update page, run by the install build (its context gives the build and its console page).
export type OperationType = 'install-router' | 'upgrade-router' | 'uninstall-router' | 'onboard' | 'offboard' | 'exclude' | 'lift-exclusion'
  | 'connect-account' | 'disconnect-account' | 'update-manager';
export type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export interface Operation {
  id: string;
  type: OperationType;
  target: Record<string, string>;
  input: Record<string, unknown>;
  context?: Record<string, unknown>; // learnt during the run: the workload id and name of an onboarding, a manager update's build
  status: 'running' | 'succeeded' | 'failed';
  steps: { name: string; status: StepStatus; startedAt?: string; finishedAt?: string; detail?: string; attempts?: number }[];
  cursor: number;
  by: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
  error?: string;
  // What an offboarding left as it was (absent when nothing): the backends a forced one left down, what their owner puts
  // back or what could not be given back, the instances still on a fallback type. Its offboard step's detail says them.
  result?: OffboardResult;
}
export interface OffboardResult {
  left?: { kind: string; id?: string; location?: string; [recorded: string]: unknown }[];
  notGivenBack?: string[];
  fallbacks?: { instance: string; from: string; to: string }[];
}

// A workload's state history over a period (R8): GET /api/workloads/{router}/{id}/history.
export interface HistoryEntry {
  from: string | null;
  to: string;
  at: string;
  cause?: string;
  by?: string;
  durationMs?: number;
  failure?: { kind: string; step: string; message: string };
  inferred?: boolean;
  hibernated?: string[]; // the instances the nap hibernated (an ASLEEP entry)
}
export interface WorkloadHistory {
  from: string;
  to: string;
  phases: import('./history').Phase[];
  totals: Record<string, number>;
  wakes: { count: number; failed: number; medianMs: number | null; maxMs: number | null };
  before: HistoryEntry | null;
  entries: HistoryEntry[];
  truncated: boolean;
  savings?: PeriodSavings; // R9
}

// Savings (R9): a period's estimate (the workload history), and the daily job's summary (the Overview).
export interface PeriodSavings {
  usd: number;
  hours: number;
  items: { item: Record<string, unknown> & { kind: string }; hourly: number; hours: number; usd: number }[];
  unpriced: { reason: string; item?: Record<string, unknown>; hours: number }[];
  baseline: { kind: string; timeZone?: string };
  discounts?: Discounts;
}
export interface SavingsSummary {
  computedAt: string;
  day: string;
  baseline: { kind: string; timeZone?: string };
  last30: { usd: number; asleepHours: number; days: { date: string; usd: number }[] };
  month: { month: string; usd: number };
  cumulative: { usd: number; since: string; lastDay: string };
  top: { account: string; region: string; router: string; workloadId: string; name?: string; usd: number }[];
  unpriced: { workloads: number; hours: number };
  workloads: number;
  dormeto: { usdMonth: number };
  discounts?: Discounts; // those of its latest day (R9.5)
}


// A workload's idle window advice (R10): GET /api/workloads/<router>/<id>/idle-window. asleepHours: hours asleep a day.
export interface IdleWindowRow { minutes: number; asleepHours: number; usdMonth: number | null; wakesPerDay: number; waitSecondsPerDay: number | null }
export interface IdleWindowAdvice {
  computedAt: string;
  from: string;
  to: string;
  current: number;
  recommended: number;
  checkMinutes: number;
  wakeSeconds: number | null;
  priced: boolean;
  windows: IdleWindowRow[];
  actual: { wakes: number; replayedWakes: number; noisy: boolean };
  wakerTargetGroup: boolean; // the waker's requests are counted (its target group on AWS, its backend service on Google Cloud)
  estimated?: boolean; // true: Google Cloud's request counts are estimates; false on AWS; absent from an earlier manager's answer
  // The replayed requests per UTC hour from `from` (managers before 0.20.0, or an answer kept from before: absent).
  hours?: { from: string; counts: number[] };
}

// The Google Cloud connection `dormeto gcp connect` recorded (manager 0.24.0).
export interface GoogleConnection {
  project: string;
  projectNumber: string;
  pool: string;
  provider: string;
  scopes: string[]; // organizations/<n>, folders/<n>, projects/<id>
  serviceAccounts: { discovery: string; command: string };
  // controller and version: what connect read of the router's Cloud Run service; absent when it left them to discovery.
  routers: { project: string; region: string; controller?: string; version?: string }[];
  googleAdded: string[];
  connectedAt: string;
  connectedBy: string;
  cli?: string;
}
// GET /api/discovery/google: the connection, null when there is none.
export interface GoogleConnectionAnswer {
  connection: GoogleConnection | null;
}
