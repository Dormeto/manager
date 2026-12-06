// Organization discovery (vision docs/specs/2026-10-04-org-discovery-design.md).

import type { Cloud } from '@dormeto/fleet/clouds';
import type { KubernetesCandidate } from './kubernetes.js';

export type BackendKind = 'instance' | 'asg' | 'ecs' | 'k8s' | 'rds-instance' | 'rds-cluster' | 'cloudsql-instance';
// The backends of an HTTP candidate (the dashboard's filter).
export const BACKEND_KINDS: readonly BackendKind[] = ['instance', 'asg', 'ecs', 'k8s'];
// The resource of a standalone candidate (vision standalone workloads design §2): the router's kinds (router lambda/src/lib/
// settings-levels.mjs resourceKindOf; on Google Cloud, a VM `instance`, a managed instance group `asg`, a Cloud SQL instance
// `cloudsql-instance`, as the router's preview names them).
export type ResourceKind = 'instance' | 'asg' | 'ecs' | 'rds-instance' | 'rds-cluster' | 'cloudsql-instance';
export const RESOURCE_KINDS: readonly ResourceKind[] = ['instance', 'asg', 'ecs', 'rds-instance', 'rds-cluster', 'cloudsql-instance'];
// What a criterion's backendKinds may name: both.
export const CRITERION_BACKEND_KINDS: readonly BackendKind[] = [...new Set([...BACKEND_KINDS, ...RESOURCE_KINDS])];

export interface Criterion {
  note?: string;
  accountIds?: string[];
  ouIds?: string[];
  accountTags?: Record<string, string[]>; // [] = any value
  regions?: string[];
  loadBalancers?: string[]; // names with *, full ARNs, or Google Cloud paths (projects/...)
  hosts?: string[]; // with *
  resourceTags?: Record<string, string[]>; // load balancer, rule or target group
  backendKinds?: BackendKind[];
  targetGroups?: string[]; // names with *, full ARNs, or Google Cloud paths (manual exclusions only, not in the configuration)
  resources?: string[]; // a standalone candidate's resource ARN (manual exclusions only, not in the configuration)
  label?: string; // set by manual exclusions: their reason in decisions and lint, instead of "global exclude N"
}

// A manual exclusion (router management): a target group, a load balancer, an account or a standalone resource, kept away
// from Dormeto.
export type ExclusionKind = 'target-group' | 'load-balancer' | 'account' | 'resource';
export const EXCLUSION_KINDS: readonly ExclusionKind[] = ['target-group', 'load-balancer', 'account', 'resource'];

export interface Exclusion {
  id: string;
  // arn: AWS's; path: a Google Cloud backend service's or URL map's; account: the AWS account or the project
  target: { kind: ExclusionKind; arn?: string; path?: string; account: string; region?: string; name: string };
  reason: string;
  by: string;
  at: string;
  expiresAt?: string;
  // Managed workloads paused for it (still to resume once lifted); account and region name the router (R4.5).
  paused?: { router: string; workloadId: string; account?: string; region?: string }[];
  liftedAt?: string; // lifted, but some workloads could not be resumed yet: no longer applies, Lift again retries
  lapsedAt?: string; // expired, and the stored candidates re-scoped since
}

export interface Filter {
  name: string;
  include: Criterion[];
  exclude: Criterion[];
}

export interface DiscoveryConfig {
  version: 1;
  mode: 'organization' | 'account';
  regions: string[]; // or ['*']
  refreshHours: number;
  globalExcludes: Criterion[];
  filters: Filter[];
  // Event-driven refresh (packaging design §5): the manager connects the ready accounts (all, or those listed) with a
  // CloudTrail trail; off, it disconnects them. Absent: off.
  eventRefresh?: { enabled: boolean; accounts?: string[] };
  // The standalone scan (vision standalone workloads design §6): on, AWS's instances, groups, services and databases that
  // no route uses are candidates too. Absent: off (the built-in), so an install that upgrades sees no new candidate.
  standalone?: 'off' | 'on';
}

export interface Account {
  id: string;
  name: string;
  ouPath: string[]; // root first, parent last
  tags: Record<string, string>;
}

export interface OrgInventory {
  accounts: Account[];
  ous: Record<string, { name: string; parent: string | null }>; // the root included, with parent null
  // Whether the run read a Google Cloud connection (absent when it read none: no Google Cloud port, or the read failed and
  // the last inventory said nothing): a project that left the inventory left the connection's scopes, or the connection.
  google?: { connected: boolean };
}

// A listener rule of a candidate.
export interface RuleRef {
  id: string; // rule ARN
  listener: string;
  priority: string;
  conditions: string;
  hosts: string[];
  managed: boolean; // tagged dormeto:workload
}

// A candidate's idle share over the last 7 days: its idle hours and its requests, null when never read. idleReadAt: when a share
// the last scan of its region did not read was read (the cloud's metrics failed, its kind was not listed, the standalone scan
// is off, the candidate is gone: the stored share stays); absent on a share the scan read itself, which its region's scan
// dates (idle-share.ts idleReadAtOf). idleUndated: such a kept share with no time known, which no scan dates.
export interface IdleShare { idleHours7d: number | null; requests7d: number | null; idleReadAt?: string; idleUndated?: true }

// An HTTP candidate: an application target group with every rule forwarding to it (id = target group ARN), or a rule that
// forwards to no single application target group (id = rule ARN). It has no `kind` (absent means HTTP).
export interface ScannedRule {
  kind?: undefined;
  id: string; // target group ARN, or rule ARN
  account: string;
  region: string;
  loadBalancer: string;
  loadBalancerArn?: string; // absent on Google Cloud (a candidate stored by an earlier build holds '')
  listener?: string; // absent on Google Cloud
  priority?: string; // absent on Google Cloud
  conditions: string;
  hosts: string[];
  targetGroup: string | null;
  targetGroupArn?: string | null; // absent on Google Cloud (an earlier build stored null)
  cloud?: Cloud; // 'gcp' on a Google Cloud candidate; an AWS one is told by its account
  backend: { kind: BackendKind; id: string; arn?: string; kubernetes?: KubernetesCandidate } | null; // arn: from 2026-10-05 scans
  tags: Record<string, string[]>; // every value of each tag on the load balancer, the target group or the rule
  rules: RuleRef[]; // sorted by priority; the first one gives priority, listener and conditions
  eligibility: 'managed' | 'eligible' | 'ineligible';
  reason?: string;
  workloadId?: string;
  idleHours7d: number | null;
  requests7d: number | null;
  idleReadAt?: string; // a share the last scan of its region did not read: when it was read (IdleShare)
  idleUndated?: true; // such a share with no time known
  // Google Cloud: the id is the backend service's path; targetGroup holds its name, loadBalancer the URL map's, region the
  // URL map's or `global`, and the AWS-only fields (targetGroupArn, loadBalancerArn, listener, priority) are absent.
  backendService?: string;
  urlMap?: string;
  lb?: { kind: 'global' | 'classic' | 'regional' | 'internal' | 'cross-region-internal' };
}

// A standalone candidate (vision standalone workloads design §6): one stoppable resource that no route uses, with no load
// balancer, listener, rule, host or target group field. On AWS by its ARN (`id` and `resourceArn`); on Google Cloud (plan 5,
// `cloud: 'gcp'`) by its path (`id` and `resource`: projects/<p>/zones/<z>/instances/<n>, …/instanceGroupManagers/<n>,
// projects/<p>/instances/<n>), its backend's `location` the zone or region, no `arn`.
export interface StandaloneRule {
  kind: 'standalone';
  id: string; // the resource's ARN, or its Google Cloud path
  account: string; // the AWS account, or the Google Cloud project
  region: string;
  resourceArn?: string; // AWS's
  resource?: string; // Google Cloud's
  cloud?: 'gcp';
  name: string; // the router's default name: the instance's Name tag or its id, the group's, service's or database's name
  // `resourceId`: a Google Cloud VM's or group's numeric id, which the onboarding's tag binding names.
  backend: { kind: ResourceKind; id: string; arn?: string; location?: string; resourceId?: string };
  tags: Record<string, string[]>; // the resource's own tags (labels on Google Cloud), one value each
  eligibility: 'managed' | 'eligible' | 'ineligible';
  reason?: string;
  workloadId?: string;
  idleHours7d: number | null; // by the default signals of its type (null: never read)
  idleReadAt?: string; // a share the last scan of its region did not read: when it was read (IdleShare)
  idleUndated?: true; // such a share with no time known
  // An HTTP candidate's fields, absent.
  loadBalancer?: never; loadBalancerArn?: never; listener?: never; priority?: never; conditions?: never; hosts?: never;
  targetGroup?: never; targetGroupArn?: never; rules?: never; requests7d?: never; backendService?: never; urlMap?: never; lb?: never;
}

// What a scan finds: HTTP candidates, and with the perimeter's standalone scan on, standalone ones.
export type DiscoveredRule = ScannedRule | StandaloneRule;
// A Google Cloud standalone resource the last scan did not list (plan 5's safety net: the router cannot see a backend service that
// uses it), as the API and the operations refuse it.
export const GOOGLE_RESOURCE_PATH = /^projects\/[^/]+\/((zones|regions)\/[^/]+\/(instances|instanceGroupManagers)|instances)\/[^/]+$/;
// `standaloneOn`: the perimeter's standalone scan (final review, minor 7): off, turn it on; on, the resource was not found, or it
// is an HTTP candidate's backend or left out.
export const notListed = (path: string, standaloneOn = false) => (standaloneOn
  ? `${path} is not a standalone candidate of the last discovery run: run discovery, then onboard it from its candidate if it is listed (an HTTP candidate's backend, or a resource left out by the perimeter or an exclusion, is not; the scan checks what the router cannot: that no load balancer uses it)`
  : `${path} is not a standalone candidate of the last discovery run: turn on Standalone resources in the discovery perimeter, run discovery, then onboard it from its candidate (the scan checks what the router cannot: that no backend service uses it)`);
export const isStandalone = <T extends { kind?: string }>(c: T): c is Extract<T, { kind: 'standalone' }> => c.kind === 'standalone';

export interface Decision {
  scope: 'in' | 'out' | 'excluded';
  reason: string;
}

export interface AccountPlan {
  account: string;
  scan: boolean;
  reason: string;
}

export interface PairPlan {
  account: string;
  region: string;
  scan: boolean;
  reason: string;
}

export interface PairResult {
  account: string;
  region: string;
  ok: boolean;
  error?: string;
  rules: DiscoveredRule[];
  ms: number;
  // What the scan could not read, said in the run: the idle shares its cloud's metrics failed for (idle-share.ts), and the
  // standalone scan's (vision standalone workloads design §6), with the kinds whose stored candidates stay as they were.
  problems?: string[];
  unread?: ResourceKind[];
}

export type Status =
  | 'pending-onboarding'
  | 'dismissed'
  | 'managed'
  | 'pending-offboarding'
  | 'ineligible'
  | 'out-of-scope'
  | 'excluded'
  | 'gone';
export const CANDIDATE_STATUSES: readonly Status[] = ['pending-onboarding', 'pending-offboarding', 'managed', 'ineligible', 'dismissed', 'excluded', 'out-of-scope', 'gone'];

// Scan state of an account (R4.5): when it and each of its regions were last scanned, and for how many successive runs a
// region had no application load balancer (scanned less often).
// Organization access (packaging design §3): whether the manager can assume a role in an account.
// discoveryOnly: the account was set up without the command role on purpose (its discovery role says so).
export type AccessState = { ok: true } | { ok: false; reason: string; discoveryOnly?: true };

export interface AccountScan {
  account: string;
  scannedAt: string;
  // emptyRuns: successive scans without any rule; skippedRuns: runs skipped since (scanned again at 6).
  regions: Record<string, { scannedAt: string; emptyRuns: number; skippedRuns?: number }>;
  runId?: string; // the run that scanned it last
  retiredAt?: string; // left the perimeter: its candidates were decided again, once (a project's: see retiredConnected)
  // A retired project's: whether a Google Cloud connection was read when its candidates were last decided; they are decided
  // again when that changes.
  retiredConnected?: boolean;
  result?: AccountResult;
  synthetic?: boolean; // written by the synthetic scanner (dev): deleted with its candidates once it is turned off
  // Both organization roles, checked at each scan (a synthetic account has none).
  // trails (event refresh on for the account, packaging design §5): per region of the perimeter, whether a CloudTrail trail
  // logs its management writes; trailsError: why they could not be read.
  access?: { discovery: AccessState; command: AccessState; checkedAt: string; trails?: Record<string, boolean>; trailsError?: string };
}

// An account of the perimeter whose access is not complete, for the Organization access panel.
export interface AccessRow {
  account: string;
  name: string;
  discovery: AccessState;
  command: AccessState;
  forwarder?: 'connected' | 'missing' | 'impossible';
  reason?: string;
}

export interface AccessCounts {
  ready: number;
  discoveryMissing: number;
  commandMissing: number;
  discoveryOnly?: number; // set up without the command role on purpose: not listed as missing it
  unchecked: number;
}

// Computed at the end of each run: the counts, every account not ready, the delegation policy.
// An account connected to event-driven refresh (packaging design §5): its forwarder role and a rule in each region.
export interface Connection {
  account: string;
  regions: string[]; // every region a connect attempted: a disconnect removes them all
  connectedAt: string;
  status?: 'connecting' | 'connected'; // connecting: a connect started and not finished (R5c review I4)
  lastError?: string; // the last connect or disconnect that failed, and when (R5c review I5)
  failedAt?: string;
}

export interface AccessSummary {
  counts: AccessCounts;
  accounts: AccessRow[]; // sorted by account
  delegation: 'ok' | 'missing' | null;
  checkedAt: string | null;
  // Event refresh on (packaging design §5): the forwarders connected, being connected by this run, and the accounts where
  // one is not possible, with the reason.
  // failed: a connect or disconnect that failed within the last day (not created again until then), with its error.
  forwarders?: { connected: number; connecting: number; impossible: { account: string; name: string; reason: string }[]; failed?: { account: string; name: string; reason: string }[] };
  // The accounts set up for discovery only, by id: the Discovery view says why Onboard is not possible there.
  discoveryOnly?: string[];
}

export interface AccessReport extends AccessSummary {
  cursor: string | null;
}

// What an account step of a run found, for the run record (scale design §5).
export interface AccountResult {
  pairs: { region: string; ok: boolean; error?: string; rules: number; ms: number; problems?: string[] }[];
  skipped: { reason: string; pairs: number }[];
  error?: string; // the account could not be reached
  lint: Record<string, { matched: number; excluded: number }>;
  written: number;
}

export interface Candidate extends ScannedRule, CandidateState {}
export interface StandaloneCandidate extends StandaloneRule, CandidateState {}
// What the store holds: both kinds.
export type AnyCandidate = Candidate | StandaloneCandidate;
// A candidate's decision, status and history (both kinds).
export interface CandidateState {
  accountName: string;
  ouPath: string[];
  scope: Decision['scope'];
  scopeReason: string;
  status: Status;
  statusReason: string;
  firstSeenAt: string;
  lastSeenAt: string;
  goneAt?: string;
  dismissed?: { by: string; at: string; note?: string };
  history: { at: string; status: Status; reason: string }[]; // newest last, at most 20
}

export interface LintFinding {
  code:
    | 'include-shadowed-by-global-exclude'
    | 'include-shadowed-by-filter-exclude'
    | 'include-everything'
    | 'include-matches-nothing'
    | 'include-only-globally-excluded';
  level: 'warning' | 'info';
  filter: string;
  include: number; // 1-based
  by?: string;
  message: string;
}

export interface RunTarget {
  account: string;
  region: string;
  status: 'ok' | 'error' | 'skipped';
  error?: string;
  reason?: string;
  ms?: number;
  rules?: number;
  // A pair scanned without all it should read: an idle share its cloud's metrics failed for (its candidates keep theirs), the
  // standalone scan without the role's RDS actions.
  problems?: string[];
}

export interface RunRecord {
  startedAt: string;
  finishedAt: string;
  trigger: 'schedule' | 'manual';
  by?: string;
  status: 'running' | 'ok' | 'partial' | 'failed' | 'skipped'; // running: planned, its accounts being scanned
  skippedReason?: string;
  error?: string;
  targets: RunTarget[]; // failed account-regions, and those where rules were found
  emptyPairs?: number; // account-regions scanned without any rule (R4.5: not listed one by one)
  skipped?: { reason: string; accounts: number; pairs: number }[]; // skipped pairs per reason (absent in older records)
  counts: Partial<Record<Status, number>>;
  lint: LintFinding[];
  delegation?: 'ok' | 'missing'; // organization mode: the delegation policy of the management account answered
  // Event refresh (packaging design §5): the accounts to connect (with their regions) and to disconnect; the state machine
  // passes them to the operations.
  connections?: { connect: { account: string; regions: string[] }[]; disconnect: string[] };
  // Google Cloud (design §6.1), present when a connection exists: projects listed, routers found, registry changes, failures per project.
  google?: { projects: number; routers: number; added: number; updated: number; removed: number; errors: { project: string; error: string }[] };
}
