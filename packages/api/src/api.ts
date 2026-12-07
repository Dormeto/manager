// Manager API: HTTP API (payload 2.0) behind the Cognito JWT authorizer. The routers answer through their controller;
// this layer adds identity, roles, aggregation over routers and the audit of mutating calls.
import { createHash } from 'node:crypto';
import {
  CANDIDATE_STATUSES, EXCLUSION_KINDS, GOOGLE_RESOURCE_PATH, InvalidCursor, notListed, activeExclusions, standaloneBackingProblems, standaloneOnboardRefusal, defaultConfig, idleReadAtOf, isStandalone, lint, rescope, restatus, validateConfig, withExclusions,
  type AccountScan, type AnyCandidate, type Candidate, type DiscoveryConfig, type DiscoveryStore, type Exclusion, type ExclusionKind, type RunRecord, type Status,
} from '@dormeto/discovery';
import type { InstalledRouter, Operation, WorkflowType } from '@dormeto/operations';
import { GoogleError, type GoogleConnection, type ServiceAccount } from '@dormeto/google';
import type { Refusal } from '@dormeto/google/router';
// The commands that fix what the manager can't do on Google Cloud, as the watchdog's probe records them too.
import { FORCE_AND_FALLBACKS_ROUTER, cloudOf, googlePath, googleScopeOf, googleServicePath, googleSourceOf, googleUpgrade, googleUpgradeUnfinished, installCommand, isAccount, isCandidateRegion, isProject, isRegion, routerTooOld, tooOldText, type Cloud, type GooglePinFile, type GoogleUpgradeAnswer, type GoogleUpgradeVerdict, GOOGLE_UPGRADE_MINIMUM, below } from '@dormeto/fleet/clouds';
import { googlePin as releasedGooglePin } from '@dormeto/fleet/google-pin';
import { GOOGLE_CALL_MS, routerCaller, type GoogleCalls, type LambdaSend } from '@dormeto/fleet/router-call';
import { STANDALONE_RECOMMENDABLE, STANDALONE_ROUTER, STANDALONE_ROUTERS, STANDALONE_WINDOWS, knowsIdleSignals, sentEtag, activityPlan, googleActivityPlan, type ActivityQuery, type GoogleBackend, type PlannedSignal, busyMinutes, signalValues, type ActivityBackend, type ActivitySettings, baselineHours, checkMinutesOf, descriptionProblem, summaryOf, type Description, type DescriptionKey, historyView, idleWindowAdvice, reporting, savingsOf, type Baseline, type Discounts, type Group, type HistoryEntry, type RouterSummary, type SavingsDay, type SavingsSettings, type SavingsSummary, type UpdateCheck, type UpdateResult, type IdleWindowAdvice, type StoppedItem, type WorkloadSummary } from '@dormeto/fleet';
import { addEnergy, savedEnergy, type Energy } from '@dormeto/fleet/energy';
import { builtInGrants, can, effective, grantsProblem, groupNameProblem, tagsProblem, type Grant, type Permission } from './access.js';
import { createGroupGrants } from './group-grants.js';
import { cleanPage, pageWarnings, problemsText, validatePage } from './page-settings.js';
import type { IdleActivity, IdleRequests } from './idle-requests.js';
import { fleetRouters, type FleetRouter } from './routers.js';
import type { Alarm, ListStatusLine } from './watchdog.js';
import { atLeastCore, compareVersions, VERSION, type UpdateService } from './update.js';
import { BUILT_IN_TYPES, IDLE_KEYS, WAKER_KEYS, defaultsProblems, idleSignalsOf, metricCloudOf, notForKind, reachOf, typesProblems, validDefaults, validTypes, withoutIdleSignals, type Kind, type MetricShape } from './settings-levels.js';

export type Router = FleetRouter;

// Operations (onboarding, R4b): created by the API, run by the workflow.
export interface OperationsApi {
  create(type: WorkflowType, input: Record<string, unknown>, by: string): Promise<Operation>;
  list(): Promise<Operation[]>;
  get(id: string): Promise<Operation | null>;
  installedRouters(): Promise<InstalledRouter[]>;
}

// The Google Cloud connection (Google Cloud manager design §4.3, §6.1): `DISC#GOOGLE` and the registry of the routers the
// manager knows, which the record fills and empties.
export interface GoogleApi {
  get(): Promise<GoogleConnection | null>;
  put(connection: GoogleConnection): Promise<void>;
  delete(): Promise<void>;
  routers: { list(): Promise<InstalledRouter[]>; put(router: InstalledRouter): Promise<void>; delete(account: string, region: string): Promise<void> };
  // A Google API's JSON answer as one of the connection's accounts, through the connection's Google instance (a Google
  // Cloud onboarding reads its project's number); a GoogleError when Google refuses.
  call?<T = unknown>(sa: ServiceAccount, method: string, url: string, body?: unknown): Promise<T>;
}

export interface ApiEvent {
  rawPath: string;
  routeKey?: string; // the route API Gateway matched (`POST /routers/credentials`, `ANY /api/{proxy+}`…)
  queryStringParameters?: Record<string, string>;
  requestContext: { http: { method: string }; authorizer?: { jwt?: { claims?: Record<string, string> }; iam?: { userArn?: string; userId?: string; accountId?: string } } };
  body?: string;
  isBase64Encoded?: boolean; // the gateway hands a body over as base64 when the request's content type is not text or JSON
}

export interface ApiResponse {
  statusCode: number;
  headers: Record<string, string>;
  body?: string;
}

// What the API asks STS for a Google Cloud router's session (AssumeRole), and what it takes of STS's answer.
export interface AssumeRoleInput {
  RoleArn: string;
  RoleSessionName: string;
  DurationSeconds: number;
  Policy: string;
}
export interface AssumedCredentials {
  AccessKeyId?: string;
  SecretAccessKey?: string;
  SessionToken?: string;
  Expiration?: Date | string;
}

export interface AuditEntry {
  id: string;
  at: string;
  who: string;
  role: Role;
  action: string;
  target: string;
  result: string;
  groups?: string[]; // the caller's custom groups
  reason?: string; // why a refused action was refused
}

export interface Audit {
  write(entry: AuditEntry): Promise<void>;
  list(): Promise<AuditEntry[]>;
}

export type Invoke = (router: Router, payload: Record<string, unknown>, options?: { async?: boolean }) => Promise<unknown>;

export type Role = 'member' | 'viewer' | 'operator' | 'admin';

// Per-user dashboard preferences.
export interface Preferences {
  refreshSeconds: number;
  // The newest version whose update notice the user dismissed (the daily check's banner).
  dismissedUpdate?: string;
}

export interface PreferencesStore {
  get(sub: string): Promise<Preferences | null>;
  put(sub: string, preferences: Preferences): Promise<void>;
}

const DEFAULT_PREFERENCES: Preferences = { refreshSeconds: 10 };

export interface UserView {
  email: string;
  role: Role;
  groups: string[]; // the custom groups
  status: string;
  enabled: boolean;
  createdAt: string | null;
  mfa?: boolean | null; // an authenticator app set up (R6c); null when Cognito could not say
}

// User management (Cognito, SES identities in the sandbox), behind the routes, roles and audit of this API.
export interface UsersService {
  list(): Promise<UserView[]>;
  invite(email: string, role: Role, groups?: string[]): Promise<{ invitation: 'sent' | 'pending-verification' }>;
  resend(email: string): Promise<{ invitation: 'sent' }>;
  setRole(email: string, role: Role): Promise<void>;
  // Custom groups (R11): their membership, and their Cognito groups' lifecycle (the grants are the fleet store's).
  // `managed`: the groups Dormeto keeps (those of the fleet store); other groups of the pool are left as they are.
  setGroups(email: string, groups: string[], managed: string[]): Promise<void>;
  createGroup(name: string, description: string): Promise<{ adopted: boolean }>;
  updateGroup(name: string, description: string): Promise<void>;
  deleteGroup(name: string): Promise<void>;
  groupNames(): Promise<string[]>;
  setEnabled(email: string, enabled: boolean): Promise<void>;
  // The user's authenticator app turned off and, when the API can, deleted: they set one up again at their next sign-in
  // (R6c). tokenDeleted: false when there was none, or the delete is not available (then, under required, the pool still
  // asks for the old device).
  resetMfa(email: string): Promise<{ tokenDeleted: boolean }>;
}

// The MFA policy (R6c): optional; operators (administrators and operators must use MFA, viewer rights until they do);
// required (everyone, also enforced by the user pool).
export type MfaMode = 'optional' | 'operators' | 'required';

// Organization discovery: its items in the manager table, and a run on demand (asynchronous Lambda invoke).
export interface DiscoveryApi {
  store: DiscoveryStore;
  run(by: string): Promise<void>;
}

// A router answered with an error (function error, unknown workload): 502 for the caller. A refusal of a router 0.37.0
// or later has its code (vision refusals design §1): invalid, not_found, conflict or unsupported. A Google Cloud router
// the manager can't use is a 409 with its own code (Google Cloud manager design §6.2): the manager's accounts can't reach
// it, it predates /v1/actions, or discovery hasn't found its controller yet.
export type RefusalCode = 'invalid' | 'not_found' | 'conflict' | 'unsupported';
export type CallRefusal = Refusal;
export class RouterError extends Error {
  constructor(message: string, readonly code?: RefusalCode, readonly refusal?: CallRefusal) {
    super(message);
  }
}
// What each refusal is for the caller; unsupported stays a router error (the routes that know the action say "upgrade").
const REFUSALS: Partial<Record<RefusalCode, [number, string]>> = { invalid: [400, 'bad_request'], not_found: [404, 'not_found'], conflict: [409, 'conflict'] };

// The calls of a router's controller (@dormeto/fleet's router caller): a synchronous one asks for refusals as answers (no
// Lambda error for the router's health) and reads one back as a RouterError with its code; a thrown error (a router before
// 0.37.0, a failure) is one without. An asynchronous call is sent as it is: nothing reads its answer, and a refusal there
// stays an error. A Google Cloud router (Google Cloud manager design §6.2) is called at its controller's /v1/actions with the
// command account's ID token, and answers as the AWS controller does; one the manager can't use is refused before any call,
// as a RouterError with its refusal: a version before 0.40.0, no connection, or no controller known yet. Every Google Cloud
// call asks for refusals (without them a router answers a workload it doesn't know with its REST JSON 404, which reads as a
// router too old); Google has no asynchronous call: an asynchronous one is sent the same way and its answer not read.
export type ControllerSend = (router: Router, input: Parameters<LambdaSend>[0]) => ReturnType<LambdaSend>;

export function routerInvoker(send: ControllerSend, google?: GoogleCalls): Invoke {
  const caller = routerCaller({ google, error: (message, { code, refusal }) => new RouterError(message, code as RefusalCode | undefined, refusal) });
  return async (router, payload, options = {}) => (router.cloud === 'gcp'
    ? caller.gcp({ ...router, version: router.installed?.version ?? '' }, payload, options)
    : caller.aws((input) => send(router, input), router.controller, payload, options));
}

// A request the API refuses: status code and machine-readable error.
export class HttpError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
  }
}

const RANK: Record<Role, number> = { member: -1, viewer: 0, operator: 1, admin: 2 };
const GROUPS: Record<string, Role> = { 'dmt-admin': 'admin', 'dmt-operator': 'operator', 'dmt-viewer': 'viewer' };
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface Identity {
  sub: string;
  username: string; // cognito:username, the user's name in the user pool
  email: string;
  groups: string[]; // the custom groups only (the built-in ones give the role)
  role: Role;
  grants: Grant[]; // what the user may do: their role's and their groups' grants, read only without the MFA the policy requires
  amr: string[] | null; // how this session signed in (the ID token's amr); null when the token has none
  via?: 'iam'; // a caller authorized by AWS_IAM on /iam/*: an administrator, outside the MFA policy
}

// A session is multi-factor when it signed in with a passkey (user verification) or with two factors.
const MULTI_FACTOR = ['mfa', 'swk', 'hwk'];
export const mfaSession = (identity: Identity): boolean | null => identity.amr && identity.amr.some((m) => MULTI_FACTOR.includes(m));

// The issuer of the Google Cloud routers' tokens (the credentials route's JWT authorizer, api.tf).
const GOOGLE_ISSUER = 'https://accounts.google.com';

// The JWT authorizer flattens arrays: "[dmt-admin dmt-viewer]", "[pwd otp mfa]".
export function identityOf(event: ApiEvent): Identity | null {
  const claims = event.requestContext.authorizer?.jwt?.claims;
  // A Google token proves a router (the credentials route's), never a user: whatever path it reached, it signs no one in.
  if (!claims?.sub || claims.iss === GOOGLE_ISSUER) return null;
  const all = (claims['cognito:groups'] ?? '').replace(/^\[|\]$/g, '').split(/[\s,]+/).filter(Boolean);
  const amr = claims.amr === undefined || claims.amr === '' ? null : claims.amr.replace(/^\[|\]$/g, '').split(/[\s,]+/).filter(Boolean);
  // No built-in group: a member, who sees workloads by their groups' grants only.
  const role = all.map((g) => GROUPS[g]).filter((r): r is Role => r !== undefined)
    .reduce<Role>((best, r) => (RANK[r] > RANK[best] ? r : best), 'member');
  const groups = all.filter((g) => !g.startsWith('dmt-'));
  return { sub: claims.sub, username: claims['cognito:username'] ?? claims.sub, email: claims.email ?? claims['cognito:username'] ?? claims.sub, groups, role, grants: builtInGrants(role), amr };
}

// A SigV4 caller of /iam/*: the IAM policy that allows execute-api:Invoke is the authorization, so it acts as an administrator.
export function iamIdentityOf(event: ApiEvent): Identity | null {
  const iam = event.requestContext.authorizer?.iam;
  if (!iam?.userArn) return null;
  return { sub: iam.userId ?? iam.userArn, username: iam.userArn, email: iam.userArn, groups: [], role: 'admin', grants: builtInGrants('admin'), amr: null, via: 'iam' };
}

// 'app' only for two factors (otp and mfa): a session that stopped at the password is 'password'.
const signInMethod = (identity: Identity): 'passkey' | 'app' | 'password' | null =>
  !identity.amr ? null : identity.amr.some((m) => m === 'swk' || m === 'hwk') ? 'passkey' : identity.amr.includes('otp') && identity.amr.includes('mfa') ? 'app' : 'password';

const reply = (statusCode: number, body?: unknown): ApiResponse => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

export interface ApiOptions {
  routers: Router[];
  invoke: Invoke;
  audit: Audit;
  now?: () => number;
  newId?: () => string;
  version: string;
  users?: UsersService;
  install?: { env: string; region: string }; // the answer of a manager not set up for updates: its env and region
  update?: UpdateService; // the manager's self-update: only when installed with the Dormeto CLI
  preferences?: PreferencesStore;
  discovery?: DiscoveryApi;
  google?: GoogleApi;
  operations?: OperationsApi;
  managerAccount?: string;
  discoveryMode?: string; // the mode of the perimeter's default configuration (DISCOVERY_MODE: organization or account)
  routerVersion?: string; // the router version the manager installs and upgrades to
  // The Google Cloud router image of the manager's release (the fleet's google-router.json when none: the tests give theirs).
  googlePin?: GooglePinFile;
  // Routers and workloads as the routers report them (scale design §4): read instead of calling every router.
  fleet?: {
    listRouters(): Promise<RouterSummary[]>; listWorkloads(): Promise<WorkloadSummary[]>; getWorkload(account: string, region: string, id: string): Promise<WorkloadSummary | null>;
    // The custom groups' grants (R11).
    listGroups?(): Promise<Group[]>;
    // A workload's tags replaced at once, after a retag (false: not stored).
    putWorkloadTags?(account: string, region: string, id: string, tags: Record<string, string>): Promise<boolean>;
    // Descriptions of routers and workloads (kept apart from the summaries).
    getDescription?(key: DescriptionKey): Promise<Description | null>;
    putDescription?(key: DescriptionKey, description: Description): Promise<void>;
    deleteDescription?(key: DescriptionKey): Promise<boolean>;
    listDescriptions?(kind: 'workload' | 'router'): Promise<Map<string, Description>>;
    putGroup?(group: Pick<Group, 'name' | 'description' | 'grants'> & { updatedBy: string }): Promise<void>;
    deleteGroup?(name: string): Promise<void>;
    // The state history (R8).
    listHistory?(account: string, region: string, id: string, from: string, to: string): Promise<{ entries: HistoryEntry[]; truncated: boolean }>;
    historyBefore?(account: string, region: string, id: string, at: string): Promise<HistoryEntry | null>;
    // What the daily savings job computed last (R9).
    getSavingsSummary?(): Promise<SavingsSummary | null>;
    // A day's savings per workload: what a member's savings are summed from (R11).
    listSavingsDay?(date: string): Promise<SavingsDay[]>;
    // The discounts for commitments (R9.5).
    getSavingsSettings?(): Promise<SavingsSettings>;
    putSavingsSettings?(discounts: Discounts, by: string): Promise<void>;
    // The daily update check (its setting, and the last result).
    getUpdateCheck?(): Promise<UpdateCheck>;
    putUpdateCheck?(check: UpdateCheck & { updatedBy: string }): Promise<void>;
    getUpdateResult?(): Promise<UpdateResult | null>;
    // A workload's idle window advice (R10), kept a day.
    getIdleWindow?(account: string, region: string, id: string): Promise<IdleWindowAdvice | null>;
    putIdleWindow?(account: string, region: string, id: string, advice: IdleWindowAdvice): Promise<void>;
    // A standalone workload's Activity history, kept a day with the settings it was computed for.
    getActivity?(account: string, region: string, id: string): Promise<unknown>;
    putActivity?(account: string, region: string, id: string, value: unknown): Promise<void>;
  };
  // The idle window advisor (R10): a workload's requests per minute, read by the discovery function.
  idleRequests?: IdleRequests;
  // A standalone workload's signals over its last days (vision standalone workloads design §6), read by the discovery function.
  idleActivity?: IdleActivity;
  // A period's savings (R9): AWS's and Google's list prices of what the naps stopped, within the baseline; Spot prices and the
  // discounts (R9.5).
  savings?: { baseline: Baseline; hourly(region: string, item: StoppedItem, discounts?: Discounts): Promise<number | null> };
  // What the caller may see in listings (everything for now; R11 scopes it by tags).
  visible?: (identity: Identity, item: { account?: string; region: string }) => boolean;
  // How long each workload's figures are kept for the bar of all workloads, whatever its state (an hour).
  statesCacheMs?: number;
  // The organization roles the manager assumes, set in its Terraform (packaging design §3).
  accessRoles?: { discoveryRole: string; commandRole: string };
  historyDays?: number; // how long the savings job's day items are kept (HISTORY_DAYS, 400)
  callTimeoutMs?: number; // a router that does not report, called directly: answer within (5 s)
  googleCallTimeoutMs?: number; // a Google Cloud router's (10 s: a cold Cloud Run start)
  callConcurrency?: number; // at most this many such calls at once (10)
  callDeadlineMs?: number; // and all of them within (20 s: API Gateway answers within 29 s); the others are not called
  // Health alarms (R6a): the watchdog's open alarms, and where the alert topic sends them.
  alerts?: {
    open(): Promise<Alarm[]>;
    subscriptions(): Promise<{ topicArn: string; subscriptions: { protocol: string; endpoint: string; pending: boolean }[] }>;
  };
  // The MFA policy (R6c) and whether a user has an authenticator app (Cognito AdminGetUser).
  // passkeys: whether the pool offers them (the module's PASSKEYS).
  mfa?: { mode: MfaMode; passkeys?: boolean; enabled(username: string): Promise<boolean> };
  // The manager's IP lists (R6b): its catalog, and what the list function last did for each list (status.json).
  ipLists?: {
    catalogUrl: string;
    catalog(): Promise<{ lists?: { name: string; url: string; action: string; refreshHours: number }[] } | null>;
    status(): Promise<{ lists?: (ListStatusLine & { dropped?: number })[] } | null>;
  };
  // The manager's settings for every router (settings.json of the lists bucket): read and rewritten whole, so the keys
  // this API does not know survive. Without it, the defaults are answered and nothing can be set. A write answers S3's
  // ETag of the object, pushed with it to the Google Cloud routers.
  // etag: settings.json's ETag as S3 gives it, null while it doesn't exist (the credentials route's answer); current: the object and its
  // ETag read at once (the push to a router just registered).
  globalSettings?: {
    read(): Promise<Record<string, unknown> | null>; write(doc: Record<string, unknown>): Promise<string | void>;
    etag?(): Promise<string | null>; current?(): Promise<{ doc: unknown; etag: string } | null>;
  };
  // The Google Cloud routers' reports (router credentials design 2026-11-15 §2, §3): where they ask for credentials (sent as
  // `events` in each manager-settings push), the role their sessions assume, the manager's bus, and STS's AssumeRole.
  routerReports?: {
    events: { url: string; audience: string };
    roleArn: string;
    bus: { name: string; arn: string; region: string };
    assume(input: AssumeRoleInput): Promise<AssumedCredentials | undefined>;
  };
}

// An alert endpoint as administrators see it: an address reduced to its first letter and domain, an ARN to its name.
export function maskEndpoint(protocol: string, endpoint: string): string {
  if (protocol === 'email' || protocol === 'email-json') {
    const [local = '', domain = ''] = endpoint.split('@');
    return `${local.slice(0, 1)}…@${domain}`;
  }
  if (endpoint.startsWith('arn:')) return endpoint.split(':').at(-1)!;
  try {
    return new URL(endpoint).host;
  } catch {
    return '…';
  }
}

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DAY_MS = 86_400_000;
// The time in each state of a Workloads row and a workload's view (7 days) and its savings (30 days): kept 5 minutes, for
// at most 10,000 workloads.
const STATES_DAYS = 7;
const COSTS_DAYS = 30;
// The idle window advisor (R10): the days of requests replayed (CloudWatch keeps one-minute data 15 days), and the
// router's idle window when the summary has none.
const IDLE_DAYS = 14;
// A standalone workload's Activity history: 7 days of its signals; its idle window's built-in (the router's STANDALONE_BUILT_IN).
const ACTIVITY_DAYS = 7;
const STANDALONE_IDLE_MINUTES = 120;
const DEFAULT_IDLE_MINUTES = 15;
const STATES_MS = 300_000;
const STATES_KEPT_MAX = 10_000;
const HOUR_MS = 3_600_000;
// The bar of all workloads reads at most this many workloads' histories at once.
const STATES_CONCURRENCY = 20;
const MONTH_HOURS = 730;
// The discounts for commitments (R9.5): read at most once a minute.
const DISCOUNTS_MS = 60_000;
const DISCOUNT_MAX = 90;
const anyDiscount = (d: Discounts) => d.compute > 0 || d.databases > 0;
const sameDiscounts = (a: Discounts, b: Discounts) => a.compute === b.compute && a.databases === b.databases;

// Seconds per state of the phases within [from, to].
function totalsWithin(phases: { state: string; from: string; to: string }[], from: string, to: string): Record<string, number> {
  const [a, b] = [Date.parse(from), Date.parse(to)];
  const totals: Record<string, number> = {};
  for (const p of phases) {
    const seconds = Math.round((Math.min(b, Date.parse(p.to)) - Math.max(a, Date.parse(p.from))) / 1000);
    if (seconds > 0) totals[p.state] = (totals[p.state] ?? 0) + seconds;
  }
  return totals;
}
const REASON_MAX = 256;
// Pause until and exclusion expiry: at most this far ahead.
const AHEAD_MAX_MS = 366 * DAY_MS;
// Candidates per page of the Discovery view: 50 by default, at most 200 (scale design §5).
const CANDIDATES_PAGE = 50;
// Accounts not ready per page of the Organization access panel.
const ACCESS_PAGE = 100;
const ACCESS_MAX = 1000;
const CANDIDATES_MAX = 200;
const ARNS: Record<Exclude<ExclusionKind, 'account' | 'resource'>, RegExp> = {
  'target-group': /^arn:aws[a-z-]*:elasticloadbalancing:([a-z0-9-]+):(\d{12}):targetgroup\/([A-Za-z0-9-]{1,32})\/[0-9a-f]{16}$/,
  'load-balancer': /^arn:aws[a-z-]*:elasticloadbalancing:([a-z0-9-]+):(\d{12}):loadbalancer\/app\/([A-Za-z0-9-]{1,32})\/[0-9a-f]{16}$/,
};
// An exclusion pauses its workloads with the reason "excluded: <reason>", which the router caps at REASON_MAX.
const EXCLUDED = 'excluded: ';
const KIND_TEXT: Record<ExclusionKind, string> = { 'target-group': 'target group', 'load-balancer': 'load balancer', account: 'account', resource: 'resource' };
// A standalone candidate's resource (vision standalone workloads design §6): region, account and the router's id of the
// resource (router lambda/src/lib/settings-levels.mjs resourceKindOf).
const RESOURCE_ARN = /^arn:aws[a-z-]*:(?:ec2:([a-z0-9-]+):(\d{12}):instance\/(i-[0-9a-f]+)|autoscaling:([a-z0-9-]+):(\d{12}):autoScalingGroup:[0-9a-f-]+:autoScalingGroupName\/(.{1,255})|ecs:([a-z0-9-]+):(\d{12}):service\/([A-Za-z0-9_\/-]{1,512})|rds:([a-z0-9-]+):(\d{12}):(?:db|cluster):([a-z][a-z0-9-]{0,62}))$/;
const RESOURCE_TEXT = 'target.arn must be the ARN of an EC2 instance, an Auto Scaling group, an ECS service, an RDS instance or an Aurora cluster';
const GROUPS_MAX = 100;
const GROUP_DESCRIPTION_MAX = 200;
const ROLES = new Set<Role>(['member', 'viewer', 'operator', 'admin']);

// The record `dormeto gcp connect` writes (Google Cloud manager design §4.3, §4.1): every field checked, the projects and
// regions as Google Cloud names them, the pool `dmt-<env>` (an env as the manager module takes it) and its provider `aws-<the manager's account>`,
// the scopes, and the two service accounts of that env in the host project.
const POOL = /^dmt-([a-z0-9]([a-z0-9-]{0,8}[a-z0-9])?)$/;
const SCOPE = /^(organizations|folders)\/\d+$/;
// A Cloud Run URL: https, a host of non-empty labels ending in run.app.
const RUN_APP = /^https:\/\/([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+run\.app$/;
// x.y.z, and a prerelease as a dev router reports it (0.40.0-dev.1).
const ROUTER_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
function googleRecord(body: Record<string, unknown>, managerAccount: string | undefined): GoogleConnection {
  const bad = (message: string): never => { throw new HttpError(400, 'bad_request', message); };
  const text = (name: string): string => (typeof body[name] === 'string' && body[name] ? (body[name] as string) : bad(`${name} must be a non-empty string`));
  const strings = (name: string, value: unknown): string[] => (Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : bad(`${name} must be a list of strings`));
  const project = text('project');
  if (!isProject(project)) bad('project must be a Google Cloud project ID');
  const projectNumber = text('projectNumber');
  if (!/^\d+$/.test(projectNumber)) bad('projectNumber must be digits');
  const pool = text('pool');
  const env = POOL.exec(pool)?.[1] ?? bad('pool must be dmt-<env>');
  const provider = `aws-${managerAccount ?? ''}`;
  if (text('provider') !== provider) bad(`provider must be ${provider}`);
  const scopes = strings('scopes', body.scopes);
  if (!scopes.every((s) => SCOPE.test(s) || (s.startsWith('projects/') && isProject(s.slice('projects/'.length))))) bad('scopes must each be organizations/<number>, folders/<number> or projects/<project ID>');
  // The names connect gives them (serviceAccountEmails of @dormeto/google).
  const named = { discovery: `dmt-${env}-discovery@${project}.iam.gserviceaccount.com`, command: `dmt-${env}-command@${project}.iam.gserviceaccount.com` };
  const accounts = body.serviceAccounts as Record<string, unknown> | undefined;
  if (accounts?.discovery !== named.discovery || accounts.command !== named.command) bad(`serviceAccounts must be ${named.discovery} and ${named.command}`);
  if (!Array.isArray(body.routers)) bad('routers must be a list');
  const routers = (body.routers as Record<string, unknown>[]).map((r) => {
    if (!isProject(r?.project)) return bad('routers[].project must be a Google Cloud project ID');
    if (!isRegion('gcp', r.region)) return bad('routers[].region must be a Google Cloud region');
    const controller = r.controller ?? '';
    if (typeof controller !== 'string' || (controller !== '' && !RUN_APP.test(controller))) return bad('routers[].controller must be an https://….run.app URL or empty');
    const version = r.version ?? '';
    if (typeof version !== 'string' || (version !== '' && !ROUTER_VERSION.test(version))) return bad('routers[].version must be a version like 0.40.0 (or 0.40.0-dev.1) or empty');
    return { project: r.project, region: r.region, ...(controller ? { controller } : {}), ...(version ? { version } : {}) };
  });
  if (new Set(routers.map((r) => `${r.project}/${r.region}`)).size !== routers.length) bad('routers must not repeat a project and region');
  return {
    project, projectNumber, pool, provider, scopes, serviceAccounts: named, routers,
    googleAdded: strings('googleAdded', body.googleAdded), connectedAt: text('connectedAt'), connectedBy: text('connectedBy'), cli: text('cli'),
  };
}

function bodyOf(event: ApiEvent): Record<string, unknown> {
  try {
    const text = event.isBase64Encoded && event.body !== undefined ? Buffer.from(event.body, 'base64').toString('utf8') : event.body ?? '{}';
    const body = JSON.parse(text) as unknown;
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Reported below.
  }
  throw new HttpError(400, 'bad_request', 'JSON object body expected');
}

// The credentials route (router credentials design 2026-11-15 §2, §3). A Google Cloud router's token names its service
// account, dmtr-<region>@<project>.iam.gserviceaccount.com (the router's install names it so): the only place its project and
// region are read from. Its session puts on the manager's bus under `dormeto.router.gcp/<project>/<region>` alone: the role
// allows the prefix, the session policy written for each call the router's own source (a literal, no policy variable).
const CREDENTIALS_ROUTE = 'POST /routers/credentials';
const CREDENTIALS_PATH = '/routers/credentials';
const ROUTER_EMAIL = /^dmtr-([a-z0-9-]+)@([a-z][a-z0-9-]*)\.iam\.gserviceaccount\.com$/;
// The most a session of a role assumed from a role lasts.
const SESSION_SECONDS = 3600;

// The project and region a Google Cloud router's token proves, null for any other token (a user's, another account's, an
// email Google has not verified). The JWT authorizer hands its claims over as strings.
function routerOfToken(claims: Record<string, unknown> | undefined): { project: string; region: string } | null {
  if (claims?.email_verified !== 'true' && claims?.email_verified !== true) return null;
  const m = ROUTER_EMAIL.exec(typeof claims.email === 'string' ? claims.email : '');
  return m && isRegion('gcp', m[1]) && isProject(m[2]) ? { project: m[2], region: m[1] } : null;
}

// A router's session name: `<project>.<region>`, in the characters STS allows and its 64 at most (a project's 30 and a
// region's name keep within them). Its source on the bus: googleSourceOf, `dormeto.router.gcp/<project>/<region>`.
const sessionNameOf = (project: string, region: string) => `${project}.${region}`.replace(/[^\w+=,.@-]/g, '-').slice(0, 64);
// The session policy: PutEvents on the manager's bus, for that router's source alone.
const sessionPolicyOf = (busArn: string, source: string) => JSON.stringify({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: 'events:PutEvents', Resource: busArn, Condition: { StringEquals: { 'events:source': source } } }],
});

function reasonIn(body: Record<string, unknown>, max = REASON_MAX): string {
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (!reason || reason.length > max) throw new HttpError(400, 'bad_request', `reason required (1 to ${max} characters)`);
  return reason;
}

// An optional date in the future, at most 366 days ahead (ISO 8601).
function aheadIn(body: Record<string, unknown>, name: string, now: number): string | undefined {
  const value = body[name];
  if (value === undefined || value === null) return undefined;
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!(at > now && at <= now + AHEAD_MAX_MS)) throw new HttpError(400, 'bad_request', `${name} must be a date in the future, within 366 days`);
  return new Date(at).toISOString();
}

function roleIn(body: Record<string, unknown>): Role {
  const role = body.role as Role;
  if (!ROLES.has(role)) throw new HttpError(400, 'bad_request', 'role must be member, viewer, operator or admin');
  return role;
}

// Workload names (routers 0.20.0 and later, vision onboarding design section 7): for people only, never in a resource
// name; trimmed, at most 64 characters, no control characters. The router derives the workload id from the target group.
const NAME_MAX = 64;
function nameOf(value: unknown, { required }: { required: boolean }): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string') throw new HttpError(400, 'bad_request', 'name must be text');
  const name = value.trim();
  if (!name && required) throw new HttpError(400, 'bad_request', 'name: required');
  if (name.length > NAME_MAX) throw new HttpError(400, 'bad_request', `name: at most ${NAME_MAX} characters`);
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new HttpError(400, 'bad_request', 'name: no control characters');
  return name || undefined;
}
// The cloud of an account (the AWS account or the Google Cloud project) as an answer's field.
const cloudField = (account: string | undefined) => { const cloud = account ? cloudOf(account) : null; return cloud ? { cloud } : {}; };


// A workload's fallback types (R7a), as its onboarding and its own settings take them: an ordered list of at most 5 type
// names of its cloud, an empty one being none. One check and one text for both routes, the router's, which checks them
// again: on AWS, EC2 instance types (router lambda/src/lib/hibernation.mjs's fallbackTypesProblems); on Google Cloud, Compute
// Engine machine types, each named once (router gcp/src/onboarding.mjs's MACHINE_TYPE and fallbackTypesProblems: one text for
// a non-list or a long one, then a bad name, then a repeat). The first problem, or null.
const INSTANCE_TYPE = /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/;
const MACHINE_TYPE = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
const FALLBACK_TYPES_MAX = 5;
function fallbackTypesProblem(types: unknown, cloud: Cloud): string | null {
  const field = 'settings: fallbackInstanceTypes';
  if (cloud === 'gcp') {
    if (!Array.isArray(types) || types.length > FALLBACK_TYPES_MAX) return `${field}: must be a list of at most ${FALLBACK_TYPES_MAX} machine types, such as e2-medium`;
    const bad = types.find((t) => typeof t !== 'string' || !MACHINE_TYPE.test(t));
    if (bad !== undefined) return `${field}: ${JSON.stringify(bad)} is not a machine type name`;
    const twice = types.find((t, i) => types.indexOf(t) !== i);
    return twice === undefined ? null : `${field}: ${twice} is named twice`;
  }
  const listed = Array.isArray(types) && types.length <= FALLBACK_TYPES_MAX && types.every((t) => typeof t === 'string' && INSTANCE_TYPE.test(t));
  return listed ? null : `${field}: must be a list of at most ${FALLBACK_TYPES_MAX} EC2 instance types, such as t3a.medium`;
}
// The first router whose `settings` action takes a workload's fallback types; an earlier one answers them as an unknown setting.
const FALLBACK_SETTING_SINCE = FORCE_AND_FALLBACKS_ROUTER;
const FALLBACK_SETTING_UNKNOWN = 'settings: unknown setting fallbackInstanceTypes';
// What a failed wake does (R7a), checked before the operation starts (the router checks it again at its preview).
function settingsOfFailures(settings: Record<string, unknown> | undefined, cloud: Cloud = 'aws') {
  const types = settings?.fallbackInstanceTypes;
  const problem = types === undefined ? null : fallbackTypesProblem(types, cloud);
  if (problem) throw new HttpError(400, 'bad_request', problem);
  const retry = settings?.failedRetrySeconds;
  if (retry !== undefined && (!Number.isInteger(retry) || (retry as number) < 10 || (retry as number) > 600)) {
    throw new HttpError(400, 'bad_request', 'settings: failedRetrySeconds: must be a whole number from 10 to 600');
  }
  if (settings?.hibernate !== undefined && typeof settings.hibernate !== 'boolean') throw new HttpError(400, 'bad_request', 'settings: hibernate must be true or false');
}
// An AWS onboarding's settings by its candidate's kind: the other kind's keys refused in the router's words (its
// notForKind, prefixed as its preview prefixes it; a test reads them from the router's checkout).
function kindSettingsFailures(settings: Record<string, unknown> | undefined, kind: Kind) {
  const key = Object.keys(settings ?? {}).find((k) => (kind === 'standalone' ? WAKER_KEYS : IDLE_KEYS).includes(k));
  if (key) throw new HttpError(400, 'bad_request', `settings: ${notForKind(key, kind)}`);
}
// An AWS onboarding's databases: RDS instances and clusters, as the onboarder takes them (router lambda/src/lib/onboarding.mjs's
// databasesOf: a kind and an identifier), refused here in one message form before an operation starts.
function rdsFailures(databases: unknown[]) {
  for (const d of databases) {
    const { kind, id } = (d && typeof d === 'object' ? d : {}) as { kind?: unknown; id?: unknown };
    // A kind-less entry is an instance for the onboarder (its databasesOf takes anything but rds-cluster as one): kept accepted.
    if ((kind !== undefined && kind !== 'rds-instance' && kind !== 'rds-cluster') || typeof id !== 'string' || !id) {
      throw new HttpError(400, 'bad_request', `databases: ${JSON.stringify(d)} is not an RDS instance or cluster: give {"kind": "rds-instance" or "rds-cluster", "id": "<identifier>"}`);
    }
  }
}
// A Google Cloud onboarding's databases: Cloud SQL instances as AWS's entries, by their names (router gcp/src/actions.mjs's
// databaseNames, cloudsql.mjs:19), each named once.
const CLOUD_SQL_NAME = /^[a-z]([-a-z0-9]{0,96}[a-z0-9])?$/;
function cloudSqlFailures(databases: unknown[]) {
  for (const d of databases) {
    const { kind, id } = (d && typeof d === 'object' ? d : {}) as { kind?: unknown; id?: unknown };
    if (kind !== 'cloudsql-instance' || typeof id !== 'string' || !CLOUD_SQL_NAME.test(id)) {
      throw new HttpError(400, 'bad_request', `databases: ${JSON.stringify(d)} is not a Cloud SQL instance: give {"kind": "cloudsql-instance", "id": "<instance name>"}`);
    }
  }
  const ids = databases.map((d) => (d as { id: string }).id);
  const twice = ids.find((id, i) => ids.indexOf(id) !== i);
  if (twice) throw new HttpError(400, 'bad_request', `databases: Cloud SQL instance ${twice} is named twice`);
}
// The body of a hibernation setting of a router or a workload: true, false, or null to inherit.
function hibernateOf(body: Record<string, unknown>): boolean | null {
  const h = body.hibernate;
  if (h !== true && h !== false && h !== null) throw new HttpError(400, 'bad_request', 'hibernate must be true, false or null');
  return h;
}
// Joined windows (schedule recurrence design, section 11): the largest gap that joins, in the router's words.
const isJoinMinutes = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 120 && (value as number) % 5 === 0;
// How long after its end a window stays in its schedule, the organization's (the user, 2026-11-02): 0 keeps them, else 30 to 3650
// days; unset, a year. In the router's words.
const isEndedDays = (value: unknown): value is number => Number.isInteger(value) && ((value as number) === 0 || ((value as number) >= 30 && (value as number) <= 3650));
function endedDaysOf(body: Record<string, unknown>): number | null {
  const days = body.endedWindowDays;
  if (days !== null && !isEndedDays(days)) throw new HttpError(400, 'bad_request', 'endedWindowDays: 0 to keep ended windows, or a whole number of days from 30 to 3650');
  return days;
}
// A level's joinMinutes in a body: its minutes, or null to unset it.
function joinMinutesOf(body: Record<string, unknown>): number | null {
  const join = body.joinMinutes;
  if (join !== null && !isJoinMinutes(join)) throw new HttpError(400, 'bad_request', 'joinMinutes: a whole number from 0 to 120, a multiple of 5');
  return join;
}
// The body of a router's settings: only the keys it holds, each to set or unset, so that one never rewrites the other. An empty
// one is refused here: the router would take it and change nothing. Its defaults are checked as the router's cloud takes them.
function routerSettingsOf(body: Record<string, unknown>, cloud: Cloud): { hibernate?: boolean | null; joinMinutes?: number | null; defaults?: Record<string, unknown> | null } {
  if (body.hibernate === undefined && body.joinMinutes === undefined && body.defaults === undefined) throw new HttpError(400, 'bad_request', 'hibernate, joinMinutes or defaults is required');
  return { ...(body.hibernate === undefined ? {} : { hibernate: hibernateOf(body) }), ...(body.joinMinutes === undefined ? {} : { joinMinutes: joinMinutesOf(body) }), ...(body.defaults === undefined ? {} : { defaults: defaultsOf(body.defaults, cloud, true) }) };
}
// What a save of the types changed, for the audit (settings at scale design §8): each type added or removed, each changed
// key of a type with its value before and after (review, 2026-11-04).
function typesChangeText(before: Record<string, unknown>[], after: { name: string }[]): string {
  const said: string[] = [];
  const named = (list: Record<string, unknown>[], name: string) => list.find((t) => t.name === name);
  for (const type of after as Record<string, unknown>[]) {
    const old = named(before, type.name as string);
    if (!old) {
      said.push(`${type.name} added`);
      continue;
    }
    const was = (old.settings ?? {}) as Record<string, unknown>;
    const now = (type.settings ?? {}) as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((k) => JSON.stringify(was[k]) !== JSON.stringify(now[k]));
    const other = ['description', 'tags'].filter((k) => JSON.stringify(old[k]) !== JSON.stringify(type[k]));
    if (keys.length || other.length) said.push(`${type.name}: ${[...keys.map((k) => `${k} ${valueText(was[k], 'default')} → ${valueText(now[k], 'default')}`), ...other.map((k) => `${k} changed`)].join(', ')}`);
  }
  for (const old of before) if (!named(after as Record<string, unknown>[], old.name as string)) said.push(`${old.name} removed`);
  return said.join('; ') || 'no change';
}
// What a router before 0.37.0 answers to a setting of the levels: unknown.
// What a router before 0.42.0 answers to an idle signal (vision standalone workloads design §4): unknown.
const IDLE_SETTING_UNKNOWN = /^settings: (defaults: )?unknown setting (idleCpuPercent|idleNetworkBytes|idleMetric)$/;
const IDLE_SINCE = STANDALONE_ROUTER;

const LEVEL_SETTING_UNKNOWN = /^settings: unknown setting (defaults|idleMinutes|waitSeconds|drainSeconds|wakeTimeoutSeconds|maxHolders|failedRetrySeconds|wakeMode|noWakeRules|wakeRules|type)$/;
// A level's defaults in a body (settings at scale design §8): each key a value or null, null for all of them; refused in the router's words.
// cloud: a router's (the organization's level, both clouds', is AWS's); idle: the level holds the idle signals (both clouds' since
// plan 5); metric: the idleMetric's shape, the router's cloud's, either at the organization's.
function defaultsOf(defaults: unknown, cloud: Cloud = 'aws', idle = false, metric: MetricShape = cloud): Record<string, unknown> | null {
  if (defaults === null) return null;
  const problems = defaultsProblems(defaults, { cloud, idle, metric });
  if (problems.length) throw new HttpError(400, 'bad_request', problems.join('; '));
  return defaults as Record<string, unknown>;
}
// A workload's settings in a body: hibernate, the levels' settings and its type, each a value or null; its join is on its schedule.
// Its fallback types (`fallbackInstanceTypes`) are no setting of the levels: a list as its onboarding takes it, checked the same
// way, an empty one removing them; null is no list.
// cloud: its router's; kind: its row's (null when the manager has none: the router decides).
function workloadSettingsOf(body: Record<string, unknown>, cloud: Cloud, kind: Kind | null = null): Record<string, unknown> {
  if (body.joinMinutes !== undefined) throw new HttpError(400, 'bad_request', 'settings: a workload\'s joinMinutes is on its schedule');
  if (!Object.keys(body).length) throw new HttpError(400, 'bad_request', 'a setting is required');
  const { hibernate, fallbackInstanceTypes, ...rest } = body;
  const fallback = fallbackInstanceTypes === undefined ? null : fallbackTypesProblem(fallbackInstanceTypes, cloud);
  const problems = [...defaultsProblems(rest, { workload: true, cloud, kind, idle: true }), ...(fallback ? [fallback] : [])];
  if (problems.length) throw new HttpError(400, 'bad_request', problems.join('; '));
  return { ...(hibernate === undefined ? {} : { hibernate: hibernateOf(body) }), ...rest, ...(fallbackInstanceTypes === undefined ? {} : { fallbackInstanceTypes }) };
}
// The body of a waiting page write: its page, an object (the validator or the router says what is wrong with it).
function pageIn(body: Record<string, unknown>): Record<string, unknown> {
  const page = body.page;
  if (typeof page !== 'object' || page === null || Array.isArray(page)) throw new HttpError(400, 'bad_request', 'page must be an object');
  return page as Record<string, unknown>;
}
// What the audit keeps of a waiting page write: its level and mode and, for a custom page, the size and SHA-256 of its HTML,
// and the same of a custom page it removes or replaces; never a page.
const customOf = (page: unknown): string | null => {
  const shown = cleanPage(page);
  return shown?.mode === 'custom' ? `${Buffer.byteLength(String(shown.html))} bytes, sha256 ${createHash('sha256').update(String(shown.html)).digest('hex')}` : null;
};
function pageText(level: string, page: Record<string, unknown> | null, before: unknown): string {
  const gone = customOf(before);
  const base = !page ? `${level} cleared` : page.mode !== 'custom' ? `${level} ${String(page.mode)}` : `${level} custom, ${customOf(page) ?? '?'}`;
  return gone ? `${base} (removed custom page: ${gone})` : base;
}
const hibernateText = (h: boolean | null) => `hibernate ${h === null ? 'inherit' : h ? 'on' : 'off'}`;
// A setting's value in the audit: a number or a mode, a count of rules, or the word for unset.
const valueText = (value: unknown, unset: string) => (value === null || value === undefined ? unset : Array.isArray(value) ? `${value.length} rule${value.length === 1 ? '' : 's'}` : String(value));
// A level's defaults in the audit: each key sent, with what it was before when known (the organization's file).
const defaultsText = (sent: Record<string, unknown> | null, unset: string, before?: Record<string, unknown>) => (sent === null
  ? `defaults ${before ? `${Object.keys(before).join(', ') || 'none'} → ` : ''}${unset}`
  : `defaults ${Object.entries(sent).map(([key, value]) => `${key} ${before ? `${valueText(before[key], unset)} → ` : ''}${valueText(value, unset)}`).join(', ')}`);
// A workload's settings in the audit, each key sent; its fallback types by their names, in their order.
const workloadSettingsText = (settings: Record<string, unknown>) => Object.entries(settings)
  .map(([key, value]) => (key === 'hibernate' ? hibernateText(value as boolean | null)
    : key === 'fallbackInstanceTypes' ? `${key} ${(value as string[]).join(', ') || 'none'}` : `${key} ${valueText(value, 'inherit')}`)).join(', ');
const joinText = (join: number | null, unset: string) => `joinMinutes ${join === null ? unset : join}`;
// What the audit keeps of a settings write, each key sent.
const settingsText = ({ hibernate, joinMinutes, endedWindowDays, defaults }: { hibernate?: boolean | null; joinMinutes?: number | null; endedWindowDays?: number | null; defaults?: Record<string, unknown> | null }, unset: string, defaultsBefore?: Record<string, unknown>) => [
  ...(hibernate === undefined ? [] : [hibernateText(hibernate)]), ...(joinMinutes === undefined ? [] : [joinText(joinMinutes, unset)]),
  ...(endedWindowDays === undefined ? [] : [`endedWindowDays ${endedWindowDays === null ? unset : endedWindowDays}`]),
  ...(defaults === undefined ? [] : [defaultsText(defaults, unset, defaultsBefore)]),
].join(', ');
export function createApi({
  routers: terraformRouters, invoke, audit, now = Date.now, newId = () => crypto.randomUUID(), version, users, install, update, preferences, discovery, google, operations, managerAccount, discoveryMode, routerVersion, googlePin = releasedGooglePin, alerts, ipLists, mfa, savings, globalSettings,
  fleet, idleRequests, idleActivity, routerReports, visible = () => true, historyDays = 400, callTimeoutMs = 5_000, googleCallTimeoutMs = GOOGLE_CALL_MS, callConcurrency = 10, callDeadlineMs = 20_000, accessRoles, statesCacheMs = 3_600_000,
}: ApiOptions) {
  // Routers of this request: written in Terraform, then installed by the manager (a unique name each: the AWS name is the
  // same in every region).
  let routers: Router[] = terraformRouters;
  async function refreshRouters() {
    routers = fleetRouters(terraformRouters, (await operations?.installedRouters()) ?? [], managerAccount);
  }
  // What the caller may see (everything until R11): anything else answers as unknown.
  const sees = (identity: Identity, account: string | undefined, region: string | undefined) => visible(identity, { account, region: region ?? '' });
  const routerOf = (name: string | undefined, identity?: Identity): Router => {
    const router = routers.find((r) => r.name === name);
    if (!router || (identity && !sees(identity, router.account ?? managerAccount ?? '', router.region))) throw new HttpError(404, 'not_found', `unknown router: ${name}`);
    return router;
  };
  const decoded = (raw: string | undefined): string => {
    try {
      return decodeURIComponent(raw ?? '');
    } catch {
      return raw ?? '';
    }
  };
  // The tag=key=value filters of a list: split at the first =, none empty.
  const tagFilter = (raw: string | undefined): [string, string][] => (raw === undefined ? [] : raw.split(',').map((pair) => {
    const at = pair.indexOf('=');
    if (at < 1) throw new HttpError(400, 'bad_request', 'tag must be key=value');
    return [pair.slice(0, at), pair.slice(at + 1)] as [string, string];
  }));
  const workloadId = (raw: string | undefined): string => {
    const id = decodeURIComponent(raw ?? '');
    if (!ID.test(id)) throw new HttpError(400, 'bad_request', `invalid workload id: ${id}`);
    return id;
  };
  const need = (identity: Identity, role: Role) => {
    if (RANK[identity.role] >= RANK[role]) return;
    // Rights the user has, waiting for their MFA (R6c): say so rather than that they lack the role.
    const own = claimed.get(identity)?.role;
    if (own && RANK[own] >= RANK[role]) throw new HttpError(403, 'forbidden', `two-step verification required to use your ${own} rights: set it up from your Account page`);
    throw new HttpError(403, 'forbidden', `${role} role required`);
  };

  // Tag-driven access (R11): what the caller's grants allow on a workload with these tags. A router before 0.30.0 sends
  // none: such a workload has {} and only a grant with no tags matches it.
  const tagsOf = (w: object | null | undefined): Record<string, string> => {
    const tags = (w as { tags?: unknown } | null | undefined)?.tags;
    return tags && typeof tags === 'object' && !Array.isArray(tags) ? tags as Record<string, string> : {};
  };
  const carriesTags = (w: object | null | undefined) => { const tags = (w as { tags?: unknown } | null | undefined)?.tags; return !!tags && typeof tags === 'object' && !Array.isArray(tags); };
  // The caller's grants give the permission on every workload (the built-in roles'), whatever the tags: nothing to look up.
  const everyWorkload = (identity: Identity, permission: Permission) => can(identity.grants, undefined, permission);
  // The tags are returned only when the source carries them (a router before 0.30.0 sends none: unknown, not empty).
  const withAccess = <T extends object>(identity: Identity, w: T) => ({
    ...w, ...(carriesTags(w) ? { tags: tagsOf(w) } : {}), can: { wake: can(identity.grants, tagsOf(w), 'wake'), nap: can(identity.grants, tagsOf(w), 'nap') },
  });
  const workloadKey = (account: string, region: string, id: string) => `${account}#${region}#${id}`;
  // The tags of every workload, by key, for the routes that filter other records (savings, alerts, operations): only
  // read when the caller's grants do not cover every workload.
  async function tagIndex(identity: Identity): Promise<Map<string, Record<string, string>>> {
    const { rows } = await listAll(identity);
    return new Map(rows.map((w) => {
      const router = routers.find((r) => r.name === w.router);
      return [workloadKey(String(w.account ?? (router ? accountOfRouter(router) : '')), String(w.region ?? router?.region ?? ''), String(w.workloadId)), tagsOf(w)] as const;
    }));
  }
  const readsIn = (identity: Identity, index: Map<string, Record<string, string>>, account: string | undefined, region: string | undefined, id: string | undefined) =>
    everyWorkload(identity, 'read') || (id !== undefined && can(identity.grants, index.get(workloadKey(account ?? '', region ?? '', id)), 'read'));
  // A refused workload action is audited, with its reason, before the 403: once a minute per user, action and target on
  // this instance (a loop of refused calls must not fill the audit); the others are logged.
  // `need`, with the refusal audited (the settings that reach every router or workload).
  async function needAudited(identity: Identity, role: Role, action: string, target: string) {
    try {
      need(identity, role);
    } catch (err) {
      await refuse(identity, action, target, (err as Error).message);
    }
  }
  const refusals = new Map<string, number>();
  const REFUSAL_AUDIT_MS = 60_000;
  async function refuse(identity: Identity, action: string, target: string, reason: string): Promise<never> {
    const t = now();
    const key = `${identity.email}\n${action}\n${target}`;
    const last = refusals.get(key);
    if (last !== undefined && t - last < REFUSAL_AUDIT_MS) {
      console.warn(JSON.stringify({ level: 'warn', event: 'RefusedActionNotAudited', who: identity.email, action, target, reason }));
    } else {
      if (refusals.size >= 1000) refusals.clear();
      refusals.set(key, t);
      await audit.write({ id: newId(), at: new Date(t).toISOString(), who: identity.email, role: identity.role, action, target, result: 'refused', groups: identity.groups, reason });
    }
    throw new HttpError(403, 'forbidden', reason);
  }
  async function permit(identity: Identity, action: string, target: string, tags: Record<string, string> | undefined, permission: Permission) {
    if (can(identity.grants, tags, permission)) return;
    let reason = `${permission} permission required on this workload`;
    const own = claimed.get(identity);
    if (own?.role !== 'member') {
      // A built-in role says as before what it lacks (also the two-step verification its rights wait for).
      try {
        need(identity, 'operator');
      } catch (err) {
        reason = (err as Error).message;
      }
    } else if (own.full && can(own.full, tags, permission)) {
      // A grant that fell to read for lack of the multi-factor session: say so.
      reason = `two-step verification required to use your ${permission} rights: set it up from your Account page`;
    }
    await refuse(identity, action, target, reason);
  }

  // The MFA policy (R6c): what Cognito says of each user's authenticator, cached per instance (5 minutes when set up, 30
  // seconds when not, so that a user who just set it up gets their rights soon; /api/me?fresh=1 reads it again).
  const mfaCache = new Map<string, { enabled: boolean; at: number }>();
  const MFA_ON_MS = 5 * 60_000;
  const MFA_OFF_MS = 30_000;
  async function mfaOf(identity: Identity, fresh: boolean): Promise<boolean> {
    const cached = mfaCache.get(identity.username);
    if (!fresh && cached && now() - cached.at < (cached.enabled ? MFA_ON_MS : MFA_OFF_MS)) return cached.enabled;
    const enabled = await mfa!.enabled(identity.username);
    mfaCache.set(identity.username, { enabled, at: now() });
    return enabled;
  }
  // The role a user's groups give, the role they act with, and their MFA, per request.
  const claimed = new WeakMap<Identity, { role: Role; enabled: boolean | null; effective: Role | null; required: boolean; full?: Grant[] }>();
  // In operators mode: operators and administrators, and anyone a group lets wake or nap.
  const mfaRequired = (role: Role, groupGrants: Grant[][]) => !!mfa && (mfa.mode === 'required'
    || (mfa.mode === 'operators' && (role === 'operator' || role === 'admin' || groupGrants.some((grants) => grants.some((g) => g.permissions.some((p) => p !== 'read'))))));
  // The custom groups' grants, read from the fleet store once a minute (tags design §4).
  const groupGrants = createGroupGrants({ list: async () => (await fleet?.listGroups?.()) ?? [], now });
  // amr counts only where the pool offers passkeys: otherwise the enrollment decides, as before.
  const session = (identity: Identity): boolean | null => (mfa?.passkeys ? mfaSession(identity) : null);
  async function applyMfa(identity: Identity, isMe: boolean, fresh: boolean) {
    const role = identity.role;
    const own = await groupGrants.of(identity.groups);
    const required = mfaRequired(role, own);
    // Cognito unable to say (throttled, the user gone): the MFA is unknown, so the rights it gives are not given.
    // A session that says how it signed in (amr) decides by itself; the authenticator is read for /api/me only.
    const enabled = mfa && ((required && session(identity) === null) || isMe)
      ? await mfaOf(identity, fresh).catch((err: Error) => {
        console.error(JSON.stringify({ level: 'error', event: 'MfaUnknown', user: identity.username, error: err.message }));
        return null;
      })
      : null;
    const mfaOk = !required || !!(session(identity) ?? enabled);
    // A member has no rights to lose: they keep the role, and their grants fall to read.
    const acting: Role | null = mfaOk ? role : mfa!.mode === 'required' ? null : role === 'member' ? 'member' : 'viewer';
    claimed.set(identity, { role, enabled: enabled ?? null, effective: acting, required, full: effective(role, own, true) });
    if (acting === null && !isMe) throw new HttpError(403, 'mfa_required', 'two-step verification required: set it up from your Account page');
    identity.role = acting ?? (role === 'member' ? 'member' : 'viewer');
    identity.grants = effective(role, own, mfaOk);
  }
  function me(identity: Identity) {
    const c = claimed.get(identity) ?? { role: identity.role, enabled: null, effective: identity.role, required: false };
    return {
      email: identity.email, groups: identity.groups, role: c.role, effectiveRole: c.effective, grants: identity.grants,
      // enabled: null when Cognito could not say.
      // method: how this session signed in; null for a token without amr.
      ...(mfa ? { mfa: { mode: mfa.mode, enabled: c.enabled, required: c.required, method: mfa.passkeys ? signInMethod(identity) : null, passkeys: mfa.passkeys ?? false } } : {}),
    };
  }

  // Mutating call: always audited, with its result or its error.
  // `run` may name the target it found (a plan's version), else the one given is kept.
  async function audited(identity: Identity, action: string, target: string, run: () => Promise<{ result: string; response: ApiResponse; target?: string }>) {
    const entry = { id: newId(), at: new Date(now()).toISOString(), who: identity.email, role: identity.role, action, target, groups: identity.groups };
    try {
      const { result, response, target: found } = await run();
      await audit.write({ ...entry, ...(found ? { target: found } : {}), result });
      return response;
    } catch (err) {
      await audit.write({ ...entry, result: `error: ${(err as Error).message}` });
      throw err;
    }
  }

  // A router called directly (it does not report): its answer within the timeout, at most callConcurrency at once, and
  // none started once the request's deadline is reached (a fleet whose reports stopped still lists within it).
  function bounded<T>(promise: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new RouterError(`no answer within ${ms} ms`)), ms); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  }
  // A router's bound: a Google Cloud router's is longer (a cold Cloud Run start).
  const callTimeout = (router: Router) => (router.cloud === 'gcp' ? googleCallTimeoutMs : callTimeoutMs);
  // A call that timed out keeps its place until the router answers (its Lambda still runs): at most callConcurrency
  // router invocations at once, without waiting for those answers.
  async function each<T, R>(items: T[], work: (item: T) => Promise<R>, timeoutOf: (item: T) => number = () => callTimeoutMs): Promise<PromiseSettledResult<R>[]> {
    const out: PromiseSettledResult<R>[] = new Array(items.length);
    const deadline = Date.now() + callDeadlineMs;
    let next = 0;
    let running = 0;
    const waiting: (() => void)[] = [];
    // A place for a call, or false once the deadline passes while waiting for one.
    const place = (left: number) => new Promise<boolean>((resolve) => {
      if (running < callConcurrency) {
        running += 1;
        resolve(true);
        return;
      }
      const take = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        const at = waiting.indexOf(take);
        if (at >= 0) waiting.splice(at, 1);
        resolve(false);
      }, left);
      waiting.push(take);
    });
    // An answer frees its place for the next waiting call.
    const free = () => {
      const take = waiting.shift();
      if (take) take();
      else running -= 1;
    };
    const notCalled = (): PromiseSettledResult<R> => ({ status: 'rejected', reason: new RouterError(`not called: no time left in this request (${callDeadlineMs} ms)`) });
    await Promise.all(Array.from({ length: Math.min(callConcurrency, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        const left = deadline - Date.now();
        if (left <= 0 || !(await place(left))) {
          out[i] = notCalled();
          continue;
        }
        const call = work(items[i]!);
        call.then(free, free);
        try {
          out[i] = { status: 'fulfilled', value: await bounded(call, Math.max(1, Math.min(timeoutOf(items[i]!), deadline - Date.now()))) };
        } catch (reason) {
          out[i] = { status: 'rejected', reason };
        }
      }
    }));
    return out;
  }

  // The summary of each registered router that reports (its account: the manager's when the configuration has none).
  const accountOfRouter = (router: Router) => router.account ?? managerAccount ?? '';
  async function reports(): Promise<{ summaries: Map<Router, RouterSummary>; workloads: WorkloadSummary[] }> {
    if (!fleet) return { summaries: new Map(), workloads: [] };
    const [summaries, workloads] = await Promise.all([fleet.listRouters(), fleet.listWorkloads()]);
    const out = new Map<Router, RouterSummary>();
    for (const router of routers) {
      const summary = summaries.find((x) => x.account === accountOfRouter(router) && x.region === router.region);
      if (summary && reporting(summary, now())) out.set(router, summary);
    }
    return { summaries: out, workloads };
  }

  // Every workload of the routers the caller sees: from the summaries of the routers that report, from the others by
  // their list action.
  // A workload's history over a period (R8): its entries from the store, the state before them, and the view of it.
  async function historyOf(account: string, region: string, id: string, from: string, to: string, summaryOf: () => Promise<{ state?: unknown; historySince?: unknown } | null>) {
    const [{ entries, truncated }, found] = await Promise.all([fleet!.listHistory!(account, region, id, from, to), fleet!.historyBefore!(account, region, id, from)]);
    // Capped (review I2): the newest entries are kept, and the time before the oldest of them is unknown.
    const before = truncated ? null : found;
    // No entry before the period, but a history that began before it (review I3: its last change expired): the state
    // then was the one before the period's first change, or, with none, the summary's.
    let initial: string | undefined;
    if (!before && !truncated) {
      const summary = await summaryOf().catch(() => null);
      if (typeof summary?.historySince === 'string' && summary.historySince < from) initial = entries[0]?.from ?? (summary.state as string | undefined);
    }
    return { view: historyView({ before, entries, from, to, now: to, initial }), before, entries, truncated };
  }

  // From a workload's last 30 days of history (user request: the bar of a Workloads row and of a workload's view): its
  // seconds in each state over the last 7 days, and, with prices, its savings over the 30 days: what its naps saved, the
  // share of its time with history asleep within the baseline, and its last nap's items priced (an estimate of a month's
  // savings at that rate). Kept 5 minutes per workload while its state stays the same; without its history, nothing
  // (never an error).
  type Costs = {
    baseline: Baseline; from: string; to: string; napAt: string | null; savedShare: number | null;
    items: { item: StoppedItem; hourly: number | null }[]; saved: { usd: number; hours: number; unpricedHours: number };
    discounts?: Discounts;
  };
  // The discounts for commitments (R9.5), read at most once a minute (a read in progress shared); a change made here is
  // seen at once, one made elsewhere within the minute, and then the figures kept, priced with the previous ones, are
  // priced again (final review 1). While the reads fail, the last ones known; none known, the read fails (no costs).
  let discountsKept: { at: number; value: Discounts } | null = null;
  let discountsAsked: Promise<Discounts> | null = null;
  function discountsOf(): Promise<Discounts> {
    if (discountsKept && now() - discountsKept.at < DISCOUNTS_MS) return Promise.resolve(discountsKept.value);
    discountsAsked ??= (async () => {
      try {
        const stored = await fleet?.getSavingsSettings?.();
        const value = { compute: stored?.compute ?? 0, databases: stored?.databases ?? 0 };
        if (discountsKept && !sameDiscounts(discountsKept.value, value)) statesKept.clear();
        discountsKept = { at: now(), value };
        return value;
      } catch (err) {
        if (!discountsKept) throw err;
        discountsKept = { at: now(), value: discountsKept.value };
        return discountsKept.value;
      } finally {
        discountsAsked = null;
      }
    })();
    return discountsAsked;
  }
  // energy: with the costs, what the last nap's items saved over its hours asleep within the baseline (costs.saved.hours),
  // in the workload's region (@dormeto/fleet/energy).
  type States = { states7d: { from: string; to: string; totals: Record<string, number> }; costs?: Costs; energy?: Energy };
  const statesKept = new Map<string, { state: unknown; at: number; value: States }>();
  // A workload's figures and when they were computed: kept maxAgeMs, and, for its own row and view, while its state stays
  // the same.
  async function statesEntry(account: string, region: string, id: string, summary: { state?: unknown; historySince?: unknown } | null,
    { maxAgeMs = STATES_MS, sameState = true } = {}): Promise<{ value: States; at: number } | undefined> {
    if (!fleet?.listHistory || !fleet.historyBefore) return undefined;
    const key = `${account}#${region}#${id}`;
    // The discounts first: a change seen elsewhere clears the figures kept. Without them, the figures have no costs.
    const discounts = savings ? await discountsOf().catch(() => null) : null;
    const t = now();
    const kept = statesKept.get(key);
    if (kept && t - kept.at < maxAgeMs && (!sameState || kept.state === summary?.state)) return kept;
    try {
      const to = new Date(t).toISOString();
      const [from, from7] = [new Date(t - COSTS_DAYS * DAY_MS).toISOString(), new Date(t - STATES_DAYS * DAY_MS).toISOString()];
      const { view } = await historyOf(account, region, id, from, to, async () => summary);
      const value: States = { states7d: { from: from7, to, totals: totalsWithin(view.phases, from7, to) } };
      if (savings && discounts) {
        const hourly = (item: StoppedItem) => savings.hourly(region, item, discounts).catch(() => null);
        const known = view.phases.filter((p) => p.state !== 'UNKNOWN').reduce((n, p) => n + (Date.parse(p.to) - Date.parse(p.from)) / HOUR_MS, 0);
        const asleep = view.phases.filter((p) => p.state === 'ASLEEP').reduce((n, p) => n + baselineHours(p.from, p.to, savings.baseline), 0);
        const last = [...view.phases].reverse().find((p) => p.state === 'ASLEEP' && p.stopped);
        const realized = await savingsOf(view.phases, { hourly, baseline: savings.baseline });
        value.costs = {
          baseline: savings.baseline, from, to, napAt: last?.from ?? null, savedShare: known ? asleep / known : null,
          items: await Promise.all((last?.stopped ?? []).map(async (item) => ({ item, hourly: await hourly(item) }))),
          saved: { usd: realized.usd, hours: realized.hours, unpricedHours: realized.unpriced.reduce((n, u) => n + u.hours, 0) },
          ...(anyDiscount(discounts) ? { discounts } : {}),
        };
        value.energy = savedEnergy(value.costs.items.map((i) => i.item), value.costs.saved.hours, region);
      }
      const entry = { state: summary?.state, at: t, value };
      // Figures without their costs because the discounts could not be read are not kept.
      if (savings && !discounts) return entry;
      if (statesKept.size >= STATES_KEPT_MAX) statesKept.clear();
      statesKept.set(key, entry);
      return entry;
    } catch {
      return undefined;
    }
  }
  const statesOf = async (account: string, region: string, id: string, summary: { state?: unknown; historySince?: unknown } | null) => (await statesEntry(account, region, id, summary))?.value;

  // All the workloads the caller sees (user request: the bar of the Workloads view): their seconds in each state over 7
  // days, their savings and the energy their naps did not use (the Overview, PR #1) added up, from each workload's figures
  // kept statesCacheMs whatever its state.
  async function allStates(seen: Record<string, unknown>[]) {
    // Read before the figures: those kept are then priced with them (final review 1).
    const discounts = savings ? await discountsOf().catch(() => null) : null;
    const queue = [...seen];
    const entries: { value: States; at: number }[] = [];
    await Promise.all(Array.from({ length: STATES_CONCURRENCY }, async () => {
      for (let w = queue.shift(); w; w = queue.shift()) {
        const router = routers.find((r) => r.name === w.router);
        if (!router) continue;
        const entry = await statesEntry(String(w.account ?? accountOfRouter(router)), String(w.region ?? router.region), String(w.workloadId), w, { maxAgeMs: statesCacheMs, sameState: false });
        if (entry) entries.push(entry);
      }
    }));
    const computedAt = entries.length ? Math.min(...entries.map((e) => e.at)) : now();
    const totals: Record<string, number> = {};
    for (const { value } of entries) for (const [state, seconds] of Object.entries(value.states7d.totals)) totals[state] = (totals[state] ?? 0) + seconds;
    const priced = entries.map((e) => e.value.costs).filter((c): c is Costs => Boolean(c));
    const hourlyOf = (c: Costs) => c.items.reduce((n, i) => n + (i.hourly ?? 0), 0);
    const pricedOnes = priced.filter((c) => c.items.some((i) => i.hourly !== null));
    // The workloads with an estimate (an item of a known shape): none, no estimate yet (never a zero said as one).
    const estimated = entries.map((e) => e.value.energy).filter((e): e is Energy => Boolean(e?.estimated));
    return {
      workloads: seen.length, computedAt: new Date(computedAt).toISOString(), cacheMinutes: statesCacheMs / 60_000,
      states7d: { from: new Date(computedAt - STATES_DAYS * DAY_MS).toISOString(), to: new Date(computedAt).toISOString(), totals },
      ...(savings && discounts ? {
        costs: {
          baseline: savings.baseline,
          saved: priced.reduce((n, c) => ({ usd: n.usd + c.saved.usd, hours: n.hours + c.saved.hours, unpricedHours: n.unpricedHours + c.saved.unpricedHours }), { usd: 0, hours: 0, unpricedHours: 0 }),
          hourly: pricedOnes.length ? pricedOnes.reduce((n, c) => n + hourlyOf(c), 0) : null,
          monthly: pricedOnes.length ? pricedOnes.reduce((n, c) => n + hourlyOf(c) * MONTH_HOURS * (c.savedShare ?? 0), 0) : null,
          priced: pricedOnes.length,
          ...(anyDiscount(discounts) ? { discounts } : {}),
        },
        energy: { ...estimated.reduce(addEnergy, { kwh: 0, co2Kg: 0, estimated: 0 }), workloads: estimated.length },
      } : {}),
    };
  }

  // A member's savings (R11) are summed from the day items the daily job wrote (kept historyDays): read once per
  // computation of the summary, shared by the requests that come meanwhile (the same promise), kept per workload and day;
  // each request then sums the workloads its caller reads, without reading the store again.
  type SavingsDays = { days: Map<string, Map<string, SavingsDay>>; stored: string[] };
  let savingsKept: { computedAt: string; built: Promise<SavingsDays> } | null = null;
  function savingsDays(summary: SavingsSummary): Promise<SavingsDays> {
    if (savingsKept?.computedAt === summary.computedAt) return savingsKept.built;
    const latest = Date.parse(`${summary.day}T00:00:00.000Z`);
    const oldest = latest - historyDays * DAY_MS;
    const last = Array.from({ length: 31 }, (_, i) => new Date(latest - (30 - i) * DAY_MS).toISOString().slice(0, 10));
    // The counted days past the history have no items any more: not read.
    const dates = [...new Set([...Object.keys(summary.counted).filter((d) => Date.parse(`${d}T00:00:00.000Z`) >= oldest), ...last])].sort();
    const built = (async () => {
      const days = new Map<string, Map<string, SavingsDay>>();
      const stored = new Set<string>();
      const queue = [...dates];
      await Promise.all(Array.from({ length: 10 }, async () => {
        for (let d = queue.shift(); d; d = queue.shift()) {
          const items = (await fleet?.listSavingsDay?.(d)) ?? [];
          if (items.length) stored.add(d);
          for (const w of items) {
            const key = workloadKey(w.account, w.region, w.workloadId);
            if (!days.has(key)) days.set(key, new Map());
            days.get(key)!.set(d, w);
          }
        }
      }));
      return { days, stored: [...stored].sort() };
    })();
    const entry = { computedAt: summary.computedAt, built };
    savingsKept = entry;
    // A failed build is not kept: the next request reads again.
    built.catch(() => { if (savingsKept === entry) savingsKept = null; });
    return built;
  }
  // The savings summary of the workloads a member reads: its totals over the same days, the top workloads and the unpriced
  // hours of the latest day. What belongs to the fleet alone (Dormeto's own cost, the failed count) is left out; the
  // cumulative runs from the first day stored.
  async function readableSavings(identity: Identity, summary: SavingsSummary) {
    const [{ days, stored }, index] = await Promise.all([savingsDays(summary), tagIndex(identity)]);
    const mine = [...days].filter(([key]) => can(identity.grants, index.get(key), 'read')).map(([, byDate]) => byDate);
    const latest = Date.parse(`${summary.day}T00:00:00.000Z`);
    const last = Array.from({ length: 31 }, (_, i) => new Date(latest - (30 - i) * DAY_MS).toISOString().slice(0, 10));
    const on = (d: string) => mine.flatMap((byDate) => byDate.get(d) ?? []);
    const sum = (d: string) => on(d).reduce((n, w) => n + w.usd, 0);
    const last30 = last.slice(1);
    const byWorkload = new Map<string, SavingsSummary['top'][number]>();
    for (const d of last30) {
      for (const w of on(d)) {
        const key = workloadKey(w.account, w.region, w.workloadId);
        const known = byWorkload.get(key) ?? { account: w.account, region: w.region, router: w.router, workloadId: w.workloadId, ...(w.name ? { name: w.name } : {}), usd: 0 };
        known.usd += w.usd;
        byWorkload.set(key, known);
      }
    }
    const counted = Object.fromEntries(stored.filter((d) => d in summary.counted).map((d) => [d, sum(d)]));
    const latestDay = on(summary.day);
    const unpriced = latestDay.filter((d) => d.unpriced.length);
    const month = summary.day.slice(0, 7);
    return {
      computedAt: summary.computedAt, day: summary.day, baseline: summary.baseline,
      last30: { usd: last30.reduce((n, d) => n + sum(d), 0), asleepHours: last30.reduce((n, d) => n + on(d).reduce((m, w) => m + w.asleepHours, 0), 0), days: last30.map((d) => ({ date: d, usd: sum(d) })) },
      month: { month, usd: last.filter((d) => d.startsWith(month)).reduce((n, d) => n + sum(d), 0) },
      // Over the days stored: those older than the history are gone.
      cumulative: { usd: stored.reduce((n, d) => n + sum(d), 0), since: stored[0] ?? summary.day, lastDay: summary.cumulative.lastDay },
      counted,
      top: [...byWorkload.values()].filter((w) => w.usd > 0).sort((a, b) => b.usd - a.usd).slice(0, 10).map((w) => ({ ...w, ...cloudField(w.account) })),
      unpriced: { workloads: unpriced.length, hours: unpriced.reduce((n, d) => n + d.unpriced.reduce((m, u) => m + u.hours, 0), 0) },
      workloads: latestDay.length,
      ...(summary.discounts ? { discounts: summary.discounts } : {}),
    };
  }

  // A description read for a detail answer, and the one line of each row of a list (one query per list). A failed read
  // never fails the answer: the key is left out (undefined), since null means "no description".
  const descriptionOf = async (key: DescriptionKey): Promise<{ description?: Description | null }> => {
    if (!fleet?.getDescription) return { description: null };
    try {
      return { description: await fleet.getDescription(key) };
    } catch {
      return {};
    }
  };
  // The description alone (GET …/description): a failed read fails the answer, so that nobody writes over an unread text.
  const storedDescription = async (key: DescriptionKey): Promise<{ description: Description | null }> => ({ description: fleet?.getDescription ? await fleet.getDescription(key) : null });
  const summariesOf = async (kind: 'workload' | 'router') => {
    const found = fleet?.listDescriptions ? await fleet.listDescriptions(kind).catch(() => new Map<string, Description>()) : new Map<string, Description>();
    return (id: string) => {
      const line = found.has(id) ? summaryOf(found.get(id)!.text) : '';
      return line ? { summary: line } : {};
    };
  };
  // PUT sets (an empty text clears) and DELETE clears a description: audited `description`, "set (N characters)" or "cleared".
  // The caller has been checked for the role; `known` throws when what it describes does not exist.
  function describeRoute(identity: Identity, event: ApiEvent, key: DescriptionKey, target: string, known: () => Promise<void>) {
    let text = '';
    if (event.requestContext.http.method === 'PUT') {
      const raw = bodyOf(event).text;
      const problem = descriptionProblem(typeof raw === 'string' ? raw.replace(/\r\n/g, '\n') : raw);
      if (problem) throw new HttpError(400, 'bad_request', problem);
      text = (raw as string).replace(/\r\n/g, '\n').trim();
    }
    return audited(identity, 'description', target, async () => {
      if (!fleet?.putDescription || !fleet.deleteDescription) throw new HttpError(404, 'not_found', 'no descriptions in this manager');
      if (!text) {
        // Clearing what does not exist is fine (idempotent); nothing is created either way.
        await fleet.deleteDescription(key);
        return { result: 'cleared', response: reply(200, { description: null }) };
      }
      await known();
      const description = { text, by: identity.email, at: new Date(now()).toISOString() };
      await fleet.putDescription(key, description);
      return { result: `set (${[...text].length} characters)`, response: reply(200, { description }) };
    });
  }

  // What the caller reads of every workload the routers report or list, with their tags and what they can do.
  async function listAll(identity: Identity) {
    const { summaries, workloads } = await reports();
    const shown = routers.filter((r) => visible(identity, { account: accountOfRouter(r), region: r.region }));
    const silent = shown.filter((r) => !summaries.has(r));
    const called = await each(silent, (r) => invoke(r, { action: 'list' }), callTimeout);
    const rows: Record<string, unknown>[] = [];
    const errors: { router: string; message: string }[] = [];
    for (const router of shown) {
      const summary = summaries.get(router);
      if (summary) {
        rows.push(...workloads.filter((w) => w.account === summary.account && w.region === summary.region)
          .sort((a, b) => a.workloadId.localeCompare(b.workloadId))
          .map(({ account: _a, router: _r, checkedAt: _c, stateAt: _s, ...w }) => ({ ...w, router: router.name, account: summary.account, ...cloudField(summary.account) })));
        continue;
      }
      const result = called[silent.indexOf(router)]!;
      if (result.status === 'fulfilled') {
        const account = accountOfRouter(router);
        rows.push(...((result.value as { workloads?: Record<string, unknown>[] }).workloads ?? []).map((w) => ({ router: router.name, ...(account ? { account } : {}), ...cloudField(account), region: router.region, ...w })));
      } else errors.push({ router: router.name, message: (result.reason as Error).message });
    }
    // The routers' rows as well (the Overview): from their summaries, or from the list answer of those that do not report.
    const routerRows = () => shown.map((router) => {
      const summary = summaries.get(router);
      // The upgrade's verdict where it needs no call (the Routers view asks the routers).
      if (summary) {
        const row = reportingRow(router, summary, workloads);
        return { ...row, ...upgradeKnown(identity, router, row.version) };
      }
      const result = called[silent.indexOf(router)]!;
      if (result.status !== 'fulfilled') return { ...where(router), error: (result.reason as Error).message, reporting: false };
      const row = listedRow(router, result.value as Listed);
      return { ...row, ...upgradeKnown(identity, router, row.version) };
    });
    return { rows, errors, routerRows };
  }

  // --- A Google Cloud router's upgrade from the manager (router upgrade design 2026-12-06 §6) ---
  // One verdict (the fleet's googleUpgrade) for the views and the operation, from the manager's release (its pin and router
  // version), the version the router runs and its `router` answer's `upgrade`. Where the answer is read anyway (the row of a
  // router that does not report, a router's details), it decides. A reporting router's row has no call: the release and the
  // report's version decide alone when they can (no release, up to date, a router before the upgrade action); else the
  // router is asked, among the list's calls (their concurrency and deadline), and what it answered, its version included,
  // or that it did not answer, is kept a minute in this container. The operation always asks the router.
  const UPGRADE_KEPT_MS = 60_000;
  type UpgradeKept = { at: number; failed?: false; answer: GoogleUpgradeAnswer | null; version: string | null } | { at: number; failed: true };
  const upgradeKept = new Map<string, UpgradeKept>();
  const upgradeKey = (router: Router) => `${accountOfRouter(router)}#${router.region}`;
  // The `upgrade` of a `router` answer, kept with the version it says: null on a router before the action.
  const keepUpgrade = (router: Router, info: unknown): GoogleUpgradeAnswer | null => {
    const { upgrade, router: said } = (info ?? {}) as { upgrade?: unknown; router?: { version?: unknown } };
    const answer = upgrade && typeof upgrade === 'object' ? upgrade as GoogleUpgradeAnswer : null;
    upgradeKept.set(upgradeKey(router), { at: now(), answer, version: typeof said?.version === 'string' ? said.version : null });
    return answer;
  };
  const upgradeVerdict = (router: Router, version: string | null | undefined, answer: GoogleUpgradeAnswer | null): GoogleUpgradeVerdict => (
    googleUpgrade(answer, { project: accountOfRouter(router), region: router.region, version: version ?? '' }, googlePin, routerVersion));
  // The router's last upgrade, as the caller may read it: who asked (an email) is the administrators' to see.
  const lastUpgrade = (identity: Identity, answer: GoogleUpgradeAnswer | null | undefined) => {
    const last = answer?.last;
    if (last == null) return {};
    if (RANK[identity.role] >= RANK.admin || typeof last !== 'object') return { last };
    const { by: _by, ...rest } = last as Record<string, unknown>;
    return { last: rest };
  };
  // A Google Cloud router's `upgrade` in a view: the verdict, with the router's last upgrade when its answer was read.
  // `answer`: the router's, read now with `version` (null: it has none); undefined: not read here, so what is kept is used,
  // with the version it said. 'ask': the router must be asked. Nothing for an AWS router, nor for a router that has just
  // failed to answer.
  function upgradeView(identity: Identity, router: Router, version: string | null | undefined, answer?: GoogleUpgradeAnswer | null): { upgrade?: GoogleUpgradeVerdict & { last?: unknown } } | 'ask' {
    if (cloudOfRouter(router) !== 'gcp') return {};
    const found = answer === undefined ? upgradeKept.get(upgradeKey(router)) : undefined;
    // Kept a minute, unless the manager's record of the router is later (an install or upgrade since: what was kept is of
    // the router before it).
    const kept = found && now() - found.at < UPGRADE_KEPT_MS && !(Date.parse(router.installed?.at ?? '') > found.at) ? found : undefined;
    const known = answer !== undefined ? answer : kept && !kept.failed ? kept.answer : undefined;
    const running = (kept && !kept.failed ? kept.version : null) ?? version ?? '';
    const view = (verdict: GoogleUpgradeVerdict) => ({ upgrade: { ...verdict, ...lastUpgrade(identity, known) } });
    if (known !== undefined) return view(upgradeVerdict(router, running, known));
    const alone = upgradeVerdict(router, running, null);
    // No release: no call. Before the upgrade action (or the manager's calls): it has no such answer.
    if (alone.possible || alone.reason === 'no-release' || (alone.reason === 'too-old' && below(running, GOOGLE_UPGRADE_MINIMUM))) return view(alone);
    // Up to date: no call either, unless its record is marked with an unfinished upgrade to the release (the operations'
    // `upgrade` step ended failed): the router says whether it finishes it. One that does not answer reads up to date.
    if (alone.reason === 'up-to-date') return router.upgradeUnfinished === googlePin.version && !kept?.failed ? 'ask' : view(alone);
    return kept?.failed ? {} : 'ask';
  }
  // The mark of an unfinished upgrade leaves the router's record once the router's answer no longer reads that upgrade
  // unfinished (the fleet's googleUpgradeUnfinished): its last upgrade no longer failed for that version, or its install
  // record at that version (it was finished, or an install replaced it), or not said. Its rows are then decided without
  // a call.
  async function settleUnfinished(router: Router, answer: GoogleUpgradeAnswer | null): Promise<void> {
    const mark = router.upgradeUnfinished;
    if (!mark || !google?.routers || googleUpgradeUnfinished(answer, mark)) return;
    try {
      const stored = (await google.routers.list()).find((r) => r.account === accountOfRouter(router) && r.region === router.region);
      if (stored?.upgradeUnfinished === mark) {
        const { upgradeUnfinished: _mark, ...rest } = stored;
        await google.routers.put(rest);
      }
      delete router.upgradeUnfinished;
    } catch (err) {
      console.warn(JSON.stringify({ level: 'warn', event: 'RouterMarkNotCleared', router: router.name, error: (err as Error).message }));
    }
  }
  // The same, without asking: nothing when the router must be asked.
  const upgradeKnown = (identity: Identity, router: Router, version: string | null | undefined, answer?: GoogleUpgradeAnswer | null) => {
    const view = upgradeView(identity, router, version, answer);
    return view === 'ask' ? {} : view;
  };
  // A router's answer for its verdict, kept. A router too old for the manager's calls has none; another failure is kept too
  // (the lists do not ask it again for a minute) and thrown.
  async function askUpgrade(router: Router): Promise<{ answer: GoogleUpgradeAnswer | null; version: string | null }> {
    try {
      const info = await invoke(router, { action: 'router' }) as { router?: { version?: unknown } } | null;
      const answer = keepUpgrade(router, info);
      await settleUnfinished(router, answer);
      return { answer, version: typeof info?.router?.version === 'string' ? info.router.version : null };
    } catch (err) {
      if (err instanceof RouterError && err.refusal === 'router_too_old') return { answer: null, version: null };
      upgradeKept.set(upgradeKey(router), { at: now(), failed: true });
      throw err;
    }
  }

  // A router that reports, from its summary and its workloads' summaries.
  function reportingRow(router: Router, summary: RouterSummary, workloads: WorkloadSummary[]) {
    const own = workloads.filter((w) => w.account === summary.account && w.region === summary.region);
    const health = (summary.health ?? {}) as { status?: string; problems?: unknown[]; lastScheduledCheckAt?: string | null };
    const updated = own.map((w) => Date.parse(String(w.updatedAt ?? ''))).filter((ms) => ms > 0);
    // An install or upgrade since its last report: the version it put there (the router reports it at its next check).
    const { version, build } = router.installed && Date.parse(router.installed.at) > Date.parse(summary.checkedAt ?? '') ? router.installed : summary;
    return {
      ...where(router), version, build, workloads: Object.values(summary.counts).reduce((n, c) => n + c, 0),
      checkSchedule: summary.checkSchedule, lastScheduledCheckAt: health.lastScheduledCheckAt ?? summary.checkedAt,
      health: { status: health.status ?? 'unknown', problems: health.problems ?? [] }, pauses: summary.pauses, workloadStates: summary.counts,
      paused: summary.pauses.length ? own.length : own.filter((w) => (w.pauses as unknown[] | undefined)?.length).length,
      lastActivityAt: updated.length ? new Date(Math.max(...updated)).toISOString() : null, reporting: true, checkedAt: summary.checkedAt,
    };
  }
  // A router that does not report, from its list answer (no health: its check schedule tells whether it is late).
  function listedRow(router: Router, listed: Listed) {
    const own = (listed.workloads ?? []) as { state?: string; pauses?: unknown[]; updatedAt?: string }[];
    const workloadStates: Record<string, number> = {};
    for (const w of own) workloadStates[String(w.state)] = (workloadStates[String(w.state)] ?? 0) + 1;
    const updated = own.map((w) => Date.parse(String(w.updatedAt ?? ''))).filter((ms) => ms > 0);
    const pauses = (listed.router as { pauses?: unknown[] } | undefined)?.pauses ?? [];
    return {
      ...where(router), version: listed.router?.version ?? null, build: listed.router?.build ?? null, workloads: own.length,
      checkSchedule: listed.router?.checkSchedule ?? null, lastScheduledCheckAt: listed.router?.lastScheduledCheckAt ?? null, pauses, workloadStates,
      paused: pauses.length ? own.length : own.filter((w) => w.pauses?.length).length,
      lastActivityAt: updated.length ? new Date(Math.max(...updated)).toISOString() : null, reporting: false,
    };
  }

  // A router older than the action (0.15 and earlier for router, pause, resume, request-nap).
  const unknownAction = (err: unknown, action: string) => err instanceof RouterError && err.message === `unknown action: ${action}`;
  async function invokeNew(router: Router, payload: Record<string, unknown>, what: string) {
    try {
      return await invoke(router, payload);
    } catch (err) {
      if (unknownAction(err, payload.action as string)) throw new RouterError(`router ${router.name} does not support ${what}: upgrade it to 0.16.0 or later`);
      throw err;
    }
  }
  // The settings action of the router (0.32.0): its problems are a 400, an older router a 409, the router's refusals as
  // the workload routes give them.
  async function settingsCall(router: Router, payload: Record<string, unknown>, by: string) {
    try {
      const result = await invoke(router, { action: 'settings', ...payload, by }) as { problems?: string[] } | null;
      // A workload's fallback types the router does not know: it predates them in its settings (the latest of these versions).
      if (Array.isArray(result?.problems) && result.problems.includes(FALLBACK_SETTING_UNKNOWN)) {
        throw new HttpError(409, 'conflict', `router ${router.name} is older than ${FALLBACK_SETTING_SINCE}: upgrade it to change a workload's fallback types`);
      }
      // An idle signal the router does not know: it predates them (standalone workloads, router 0.42.0).
      if (Array.isArray(result?.problems) && result.problems.some((p) => IDLE_SETTING_UNKNOWN.test(p))) throw new HttpError(409, 'conflict', `upgrade the router to ${IDLE_SINCE}`);
      // A setting of the levels the router does not know: it predates them (settings at scale, router 0.37.0).
      if (Array.isArray(result?.problems) && result.problems.some((p) => LEVEL_SETTING_UNKNOWN.test(p))) throw new HttpError(409, 'conflict', 'upgrade the router to 0.37.0');
      if (Array.isArray(result?.problems) && result.problems.length) throw new HttpError(400, 'bad_request', result.problems.join('; '));
      return result;
    } catch (err) {
      if (unknownAction(err, 'settings')) throw new HttpError(409, 'conflict', 'upgrade the router to 0.32.0');
      if (err instanceof RouterError && err.message.includes('written by Terraform')) throw new HttpError(409, 'conflict', err.message);
      if (err instanceof RouterError && err.message.startsWith('workload not configured')) throw new HttpError(404, 'not_found', err.message);
      throw err;
    }
  }
  // The organization's settings pushed to every Google Cloud router that has a controller (Google Cloud manager design
  // §5.5, §6.5), or to those `only` keeps: those routers can't read settings.json. With them, where to ask for credentials
  // (router credentials design §5), when the manager has the routers' reports. 10 at a time within the request's bound; a
  // router that fails gets them when its next check reports another ETag (the fleet function), or at the watchdog's probe if
  // it is silent, and the write's answer stays as it is. Not a router below 0.40.0, which can't take them: upgraded, its first check reports another ETag.
  async function pushSettings(settings: unknown, etag: string | void, only: (r: Router) => boolean = () => true) {
    const targets = routers.filter((r) => r.cloud === 'gcp' && r.controller && !routerTooOld(r.installed?.version ?? '') && only(r));
    if (!targets.length) return;
    // The idle signals only to a router whose version knows them (plan 5), never before or to one of a version not known.
    const summaries = fleet ? await fleet.listRouters().catch(() => [] as RouterSummary[]) : [];
    const versionOf = (r: Router) => (summaries.find((x) => x.account === accountOfRouter(r) && x.region === r.region)?.version ?? r.installed?.version ?? null) as string | null;
    const payloadOf = (r: Router) => {
      const sent = knowsIdleSignals('gcp', versionOf(r)) ? settings : withoutIdleSignals(settings);
      return { action: 'manager-settings', settings: sent, etag: sentEtag(etag ?? '', settings, sent), ...(routerReports ? { events: routerReports.events } : {}) };
    };
    const results = await each(targets, (r) => invoke(r, payloadOf(r)), callTimeout);
    results.forEach((result, i) => {
      if (result.status === 'rejected') console.warn(JSON.stringify({ level: 'warn', event: 'ManagerSettingsNotPushed', router: targets[i]!.name, error: (result.reason as Error).message }));
    });
  }
  // The one writer of settings.json: an idle signal the write adds or changes at the organization's level (its defaults or a
  // type) waits for every router to know them (vision standalone workloads design §6): a router before 0.42.0 would drop the
  // whole type, and a Google Cloud router has none yet. Then the Google Cloud routers are pushed it (without idle signals).
  async function writeSettings(next: Record<string, unknown>, before: unknown) {
    await idleGate(next, before);
    if (!globalSettings) throw new HttpError(404, 'not_found', 'no settings in this manager');
    await pushSettings(next, await globalSettings.write(next));
  }
  async function idleGate(next: unknown, before: unknown) {
    const was = idleSignalsOf(before);
    const added = Object.entries(idleSignalsOf(next)).some(([where, value]) => was[where] !== value);
    if (!added) return;
    await refreshRouters();
    const summaries = fleet ? await fleet.listRouters().catch(() => [] as RouterSummary[]) : [];
    // Each router by its cloud's first version that knows them (plan 5: a Google Cloud router too, from its own).
    const behind = routers.flatMap((r): string[] => {
      const cloud = r.cloud === 'gcp' ? 'gcp' : 'aws';
      const summary = summaries.find((x) => x.account === accountOfRouter(r) && x.region === r.region);
      const version = (typeof summary?.version === 'string' ? summary.version : null) ?? r.installed?.version ?? null;
      if (!version) return [`${r.name} (version not known)`];
      return knowsIdleSignals(cloud, version) ? [] : [`${r.name} (${version})`];
    });
    if (behind.length) {
      const floor = STANDALONE_ROUTERS.aws === STANDALONE_ROUTERS.gcp ? STANDALONE_ROUTERS.aws : `${STANDALONE_ROUTERS.aws} on AWS, ${STANDALONE_ROUTERS.gcp} on Google Cloud,`;
      throw new HttpError(409, 'conflict', `the organization's idle signals need every router at ${floor} or later: ${behind.length} router${behind.length === 1 ? '' : 's'} must be upgraded first: ${behind.join(', ')}`);
    }
  }
  // settings.json as written, null while it does not exist; 'unreadable' when it is not JSON or not an object (written
  // by hand): read as never set. Only a write naming hibernate replaces it, so that an administrator can repair it: another would
  // lose an organization's hibernate:false without saying so.
  const UNREADABLE_SETTINGS = 'settings.json is unreadable: this write would replace it, losing what it holds. Repair the file, or set hibernate, which replaces it.';
  async function readSettings(): Promise<Record<string, unknown> | null | 'unreadable'> {
    let doc: unknown;
    try {
      doc = globalSettings ? await globalSettings.read() : null;
    } catch (err) {
      if (err instanceof SyntaxError) return 'unreadable';
      throw err;
    }
    return doc === null || (typeof doc === 'object' && !Array.isArray(doc)) ? doc as Record<string, unknown> | null : 'unreadable';
  }

  // The waiting page action of the router (0.35.0): its problems are a 400, an older router a 409, the router's refusals as
  // the workload routes give them.
  async function pageCall(router: Router, payload: Record<string, unknown>, by: string) {
    try {
      const result = await invoke(router, { action: 'waiting-page', ...payload, by }) as { problems?: string[] } | null;
      if (Array.isArray(result?.problems) && result.problems.length) throw new HttpError(400, 'bad_request', problemsText(result.problems));
      return result;
    } catch (err) {
      if (unknownAction(err, 'waiting-page')) throw new HttpError(409, 'conflict', 'upgrade the router to 0.35.0');
      if (err instanceof RouterError && err.message.includes('written by Terraform')) throw new HttpError(409, 'conflict', err.message);
      if (err instanceof RouterError && err.message.startsWith('workload not configured')) throw new HttpError(404, 'not_found', err.message);
      throw err;
    }
  }
  // A custom page runs scripts on the application's own address (design §11): setting, replacing or clearing one is the
  // administrators', at every level and by every path. The refusal is audited.
  async function needAdminForCustom(identity: Identity, action: string, target: string) {
    try {
      need(identity, 'admin');
    } catch (err) {
      await refuse(identity, action, target, `${(err as Error).message}: a custom waiting page runs scripts on the application's own address`);
    }
  }
  // The waiting page of a router (administrators) or of one of its workloads (operators and administrators, but a custom
  // page, or a page over one, only administrators: the router is asked what is stored before an operator's write).
  async function waitingPageRoute(identity: Identity, event: ApiEvent, method: string, router: Router, workloadId?: string): Promise<ApiResponse> {
    const level = workloadId ? 'workload' : 'router';
    const target = workloadId ? `${router.name}/${workloadId}` : router.name;
    const which = workloadId ? { workloadId } : {};
    if (method === 'GET') return reply(200, await pageCall(router, { op: 'get', ...which }, identity.email));
    const clearing = method === 'DELETE';
    const name = clearing ? 'waiting-page-clear' : 'waiting-page';
    await needAudited(identity, workloadId ? 'operator' : 'admin', name, target);
    const page = clearing ? null : pageIn(bodyOf(event));
    const stored = () => pageCall(router, { op: 'get', ...which }, identity.email).then((view) => (view as { own?: unknown } | null)?.own);
    let before: unknown;
    let read = false;
    if (RANK[identity.role] < RANK.admin) {
      if (page && page.mode !== 'template') await needAdminForCustom(identity, name, target);
      else {
        // What is stored, as the router reads it: anything but no page or a template is taken as custom.
        before = await stored();
        read = true;
        if (before !== null && (before as { mode?: unknown } | undefined)?.mode !== 'template') await needAdminForCustom(identity, name, target);
      }
    }
    return audited(identity, name, target, async () => {
      // An administrator's read is to audit the custom page the write removes or replaces.
      if (!read) before = await stored();
      const result = await pageCall(router, { op: clearing ? 'delete' : 'put', ...which, ...(page ? { page } : {}) }, identity.email);
      return { result: pageText(level, page, before), response: reply(200, result) };
    });
  }

  const cloudOfRouter = (router: Router): Cloud => router.cloud ?? cloudOf(accountOfRouter(router)) ?? 'aws';
  const where = (router: Router) => ({
    name: router.name, region: router.region, ...(router.account ? { account: router.account } : {}), cloud: cloudOfRouter(router), ...(router.source ? { source: router.source } : {}),
    ...(router.clusters ? { clusters: router.clusters } : {}),
  });

  type RouterInfo = {
    router: { version?: string; build?: string };
    pauses: unknown[];
    workloads: { total: number; byState: Record<string, number>; paused: number; lastActivityAt: string | null };
    health: { status: string; problems: unknown[]; checkSchedule: string | null; lastScheduledCheckAt: string | null };
  };
  type Listed = { router?: { version?: string; build?: string; checkSchedule?: string; lastScheduledCheckAt?: string }; workloads?: unknown[] };

  // One row of the Routers view: the router action, or the list of a router older than 0.16.
  async function routerRow(router: Router, identity: Identity) {
    try {
      const info = await invoke(router, { action: 'router' }) as RouterInfo;
      return {
        ...where(router), version: info.router.version ?? null, build: info.router.build ?? null, workloads: info.workloads.total,
        checkSchedule: info.health.checkSchedule, lastScheduledCheckAt: info.health.lastScheduledCheckAt,
        health: { status: info.health.status, problems: info.health.problems }, pauses: info.pauses,
        workloadStates: info.workloads.byState, paused: info.workloads.paused, lastActivityAt: info.workloads.lastActivityAt,
        // A Google Cloud router's upgrade, from this same answer.
        ...(router.cloud === 'gcp' ? upgradeKnown(identity, router, info.router.version, keepUpgrade(router, info)) : {}),
      };
    } catch (err) {
      // A Google Cloud router the manager can't use: the refusal (the Routers view gives its command) and the version the
      // registry knows (a router too old is listed with it).
      const refused = err instanceof RouterError && err.refusal ? { refusal: err.refusal, ...(router.installed?.version ? { version: router.installed.version } : {}) } : {};
      // Too old for the manager's calls: its upgrade is the CLI's. Any other failure says nothing of its upgrade.
      const upgrade = err instanceof RouterError && err.refusal === 'router_too_old' ? upgradeKnown(identity, router, router.installed?.version, null) : {};
      if (!unknownAction(err, 'router')) return { ...where(router), ...refused, error: (err as Error).message, ...upgrade };
    }
    try {
      const listed = await invoke(router, { action: 'list' }) as Listed;
      return {
        ...where(router), version: listed.router?.version ?? null, build: listed.router?.build ?? null, workloads: (listed.workloads ?? []).length,
        // Health of the automatic naps: when the schedule last ran the idle check.
        checkSchedule: listed.router?.checkSchedule ?? null, lastScheduledCheckAt: listed.router?.lastScheduledCheckAt ?? null,
      };
    } catch (err) {
      return { ...where(router), error: (err as Error).message };
    }
  }

  // Pause of a router (no workload id) or a workload: the body checked here, the router enforces it.
  function pauseRequest(event: ApiEvent, identity: Identity, workloadId?: string) {
    const body = bodyOf(event);
    const reason = reasonIn(body);
    const until = aheadIn(body, 'until', now());
    if (body.keepAsleep !== undefined && typeof body.keepAsleep !== 'boolean') throw new HttpError(400, 'bad_request', 'keepAsleep must be true or false');
    const keepAsleep = body.keepAsleep === true;
    const payload = { action: 'pause', ...(workloadId ? { workloadId } : {}), by: identity.email, reason, ...(until ? { until } : {}), keepAsleep };
    const text = (woken: string[]) => [reason, ...(until ? [`until ${until}`] : []), ...(keepAsleep ? ['keep asleep'] : []), ...(woken.length ? [`woken ${woken.join(', ')}`] : [])].join('; ');
    return { payload, text };
  }

  async function pauseRoute(identity: Identity, event: ApiEvent, router: Router, action: string, workloadId?: string, allow?: (permission: Permission) => Promise<void>) {
    if (!allow) need(identity, 'operator');
    const target = workloadId ? `${router.name}/${workloadId}` : router.name;
    const prefix = workloadId ? '' : 'router-';
    if (action === 'pause') {
      const { payload, text } = pauseRequest(event, identity, workloadId);
      // A pause that wakes the workload (without keep asleep) also needs wake.
      if (allow) {
        await allow('nap');
        if (!payload.keepAsleep) await allow('wake');
      }
      return audited(identity, `${prefix}pause`, target, async () => {
        const result = await invokeNew(router, payload, 'pause') as { woken?: string[] };
        return { result: text(result?.woken ?? []), response: reply(200, result) };
      });
    }
    if (allow) await allow('nap');
    return audited(identity, `${prefix}resume`, target, async () => {
      const result = await invokeNew(router, { action: 'resume', ...(workloadId ? { workloadId } : {}), by: identity.email }, 'resume') as { resumed?: boolean };
      return { result: result?.resumed ? 'resumed' : 'not paused', response: reply(200, result) };
    });
  }

  const memberRoute = (method: string, [resource, a, b, action, extra]: string[]): boolean => {
    if (resource === 'preferences') return !a && (method === 'GET' || method === 'PUT');
    if (extra !== undefined) return false;
    if (method === 'GET') {
      if (resource === 'settings') return (a === 'workloads' || a === 'waiting-page' || a === 'types') && !b;
      if (resource === 'workloads') return !a || (a === 'states' && !b) || (!!b && (!action || action === 'history' || action === 'idle-window' || action === 'description' || action === 'waiting-page'));
      return (resource === 'savings' || resource === 'alerts') ? !a : resource === 'operations' && !b;
    }
    if (resource === 'workloads' && !!a && !!b && action === 'schedule') return method === 'PUT' || method === 'DELETE';
    return method === 'POST' && resource === 'workloads' && !!a && !!b && ['wake', 'nap', 'pause', 'resume'].includes(action ?? '');
  };

  async function route(method: string, parts: string[], identity: Identity, event: ApiEvent): Promise<ApiResponse> {
    const [resource, a, b, action] = parts;
    if (method === 'GET' && resource === 'me' && !a) return reply(200, me(identity));
    // A member reaches their preferences and the routes of workloads, savings, alerts and operations, each filtered by
    // their grants below: none of the fleet's other routes.
    if (identity.role === 'member' && !memberRoute(method, parts)) {
      // A member's attempt to write a waiting page is audited, as an operator's is.
      const page = parts[0] === 'settings' ? parts[1] === 'waiting-page' && parts.length === 2 : parts[0] === 'routers' ? parts[2] === 'waiting-page' && parts.length === 3 : parts[0] === 'workloads' && parts[3] === 'waiting-page' && parts.length === 4;
      if (page && (method === 'PUT' || method === 'DELETE')) {
        const target = parts[0] === 'settings' ? 'organization' : parts[0] === 'routers' ? decoded(parts[1]) : `${decoded(parts[1])}/${decoded(parts[2])}`;
        await refuse(identity, method === 'DELETE' ? 'waiting-page-clear' : 'waiting-page', target, `${parts[0] === 'workloads' ? 'operator' : 'admin'} role required`);
      }
      throw new HttpError(403, 'forbidden', 'viewer role required');
    }

    if (resource === 'preferences' && !a && preferences) {
      if (method === 'GET') return reply(200, { ...DEFAULT_PREFERENCES, ...((await preferences.get(identity.sub)) ?? {}) });
      if (method === 'PUT') {
        const body = bodyOf(event);
        const stored = { ...DEFAULT_PREFERENCES, ...((await preferences.get(identity.sub)) ?? {}) };
        const saved = { ...stored };
        // Each field is optional but one: what is not sent is kept.
        if (body.dismissedUpdate !== undefined) {
          if (typeof body.dismissedUpdate !== 'string' || !VERSION.test(body.dismissedUpdate)) throw new HttpError(400, 'bad_request', 'dismissedUpdate must be a version');
          saved.dismissedUpdate = body.dismissedUpdate;
        }
        if (body.refreshSeconds !== undefined || body.dismissedUpdate === undefined) {
          const refresh = body.refreshSeconds;
          if (!Number.isInteger(refresh) || (refresh !== 0 && ((refresh as number) < 5 || (refresh as number) > 600))) {
            throw new HttpError(400, 'bad_request', 'refreshSeconds must be 0 (off) or an integer from 5 to 600');
          }
          saved.refreshSeconds = refresh as number;
        }
        await preferences.put(identity.sub, saved);
        return reply(200, saved);
      }
    }

    if (method === 'GET' && resource === 'ip-lists' && !a) {
      if (!ipLists) return reply(200, { catalog: null, lists: [] });
      const [catalog, status] = await Promise.all([ipLists.catalog(), ipLists.status()]);
      const lines = new Map((status?.lists ?? []).map((l) => [l.name, l]));
      return reply(200, {
        catalog: ipLists.catalogUrl,
        lists: (catalog?.lists ?? []).map(({ name, url, action, refreshHours }) => {
          const l = lines.get(name);
          // The version published, when it comes from this URL; the last attempt, when it tried this URL.
          const published = l && l.url === url ? { version: l.version, entries: l.entries, dropped: l.dropped, fetchedAt: l.fetchedAt } : {};
          const attempted = l && (l.attemptUrl ?? l.url) === url ? { lastAttemptAt: l.lastAttemptAt, error: l.error, errorAt: l.errorAt } : {};
          const done = { ...published, ...attempted };
          return { name, url, action, refreshHours, ...Object.fromEntries(Object.entries(done).filter(([, v]) => v !== undefined)) };
        }),
      });
    }

    // The defaults of every router, hibernation (EC2 hibernation §3), joined windows (schedule recurrence design, section 11) and
    // how long an ended window stays: everyone reads them, administrators set them. What a write does not send stays.
    if (resource === 'settings' && a === 'workloads' && !b && (method === 'GET' || method === 'PUT')) {
      const shown = (doc: Record<string, unknown> | null | 'unreadable') => {
        if (doc === 'unreadable') return { hibernate: true, joinMinutes: null, endedWindowDays: null, defaults: {}, updatedAt: null, updatedBy: null, error: 'settings.json is unreadable' };
        const { hibernate, joinMinutes, endedWindowDays, defaults } = (doc?.workloads ?? {}) as { hibernate?: unknown; joinMinutes?: unknown; endedWindowDays?: unknown; defaults?: unknown };
        return {
          hibernate: typeof hibernate === 'boolean' ? hibernate : true,
          joinMinutes: isJoinMinutes(joinMinutes) ? joinMinutes : null,
          endedWindowDays: isEndedDays(endedWindowDays) ? endedWindowDays : null,
          // The organization's defaults of the workload settings (settings at scale design §6), their valid keys.
          defaults: validDefaults(defaults),
          // Which cloud its idleMetric applies to (plan 5: a router ignores the other cloud's shape).
          ...(metricCloudOf(validDefaults(defaults).idleMetric) ? { idleMetricCloud: metricCloudOf(validDefaults(defaults).idleMetric) } : {}),
          updatedAt: typeof doc?.updatedAt === 'string' ? doc.updatedAt : null, updatedBy: typeof doc?.updatedBy === 'string' ? doc.updatedBy : null,
        };
      };
      if (method === 'GET') return reply(200, shown(await readSettings()));
      await needAudited(identity, 'admin', 'settings', 'workloads');
      if (!globalSettings) throw new HttpError(404, 'not_found', 'no settings in this manager');
      const body = bodyOf(event);
      const { hibernate } = body;
      if (hibernate === undefined && body.joinMinutes === undefined && body.endedWindowDays === undefined && body.defaults === undefined) throw new HttpError(400, 'bad_request', 'hibernate, joinMinutes, endedWindowDays or defaults is required');
      if (hibernate !== undefined && typeof hibernate !== 'boolean') throw new HttpError(400, 'bad_request', 'hibernate must be true or false');
      const joinMinutes = body.joinMinutes === undefined ? undefined : joinMinutesOf(body);
      const endedWindowDays = body.endedWindowDays === undefined ? undefined : endedDaysOf(body);
      const defaults = body.defaults === undefined ? undefined : defaultsOf(body.defaults, 'aws', true, 'any');
      return audited(identity, 'settings', 'workloads', async () => {
        // The whole document is read and written back: another key (a later setting) is kept, and the last write wins.
        const found = await readSettings();
        if (found === 'unreadable' && hibernate === undefined) throw new HttpError(409, 'conflict', UNREADABLE_SETTINGS);
        if (found === 'unreadable') console.warn(JSON.stringify({ level: 'warn', event: 'GlobalSettingsReplaced', reason: 'settings.json is unreadable', by: identity.email }));
        const doc = found === 'unreadable' ? {} : found ?? {};
        const workloads = doc.workloads && typeof doc.workloads === 'object' && !Array.isArray(doc.workloads) ? doc.workloads as Record<string, unknown> : {};
        const updatedAt = new Date(now()).toISOString();
        const { joinMinutes: stored, endedWindowDays: storedDays, defaults: storedDefaults, ...others } = workloads;
        const join = joinMinutes === undefined ? stored : joinMinutes;
        const days = endedWindowDays === undefined ? storedDays : endedWindowDays;
        // The defaults sent are merged with the valid ones held: a key sent null is removed, null for all of them clears them.
        const before = validDefaults(storedDefaults);
        const merged = defaults === undefined ? storedDefaults : defaults === null ? undefined
          : Object.fromEntries(Object.entries({ ...before, ...defaults }).filter(([, value]) => value !== null));
        const keptDefaults = merged && typeof merged === 'object' && Object.keys(merged).length ? { defaults: merged } : {};
        const next = {
          ...doc,
          workloads: {
            ...others, ...(hibernate === undefined ? {} : { hibernate }), ...(join === undefined || join === null ? {} : { joinMinutes: join }),
            ...(days === undefined || days === null ? {} : { endedWindowDays: days }), ...keptDefaults,
          },
          updatedAt, updatedBy: identity.email,
        };
        await writeSettings(next, doc);
        const sent = { ...(hibernate === undefined ? {} : { hibernate: hibernate as boolean }), ...(joinMinutes === undefined ? {} : { joinMinutes }), ...(endedWindowDays === undefined ? {} : { endedWindowDays }), ...(defaults === undefined ? {} : { defaults }) };
        return { result: settingsText(sent, 'default', before), response: reply(200, { ...shown(next), note: 'routers apply it at their next check, within 5 minutes' }) };
      });
    }

    // The organization's workload types (settings at scale design §5, §8): the custom ones and the built-in ones' defaults, under
    // workloads.types of settings.json. Every role reads them, administrators replace them whole.
    if (resource === 'settings' && a === 'types' && !b && (method === 'GET' || method === 'PUT')) {
      const shownTypes = (doc: Record<string, unknown> | null | 'unreadable') => ({
        types: doc === 'unreadable' ? [] : validTypes((doc?.workloads as Record<string, unknown> | undefined)?.types), builtIn: BUILT_IN_TYPES,
        // By type, which cloud its idleMetric applies to (plan 5).
        ...((clouds) => (Object.keys(clouds).length ? { idleMetricClouds: clouds } : {}))(Object.fromEntries((doc === 'unreadable' ? [] : validTypes((doc?.workloads as Record<string, unknown> | undefined)?.types))
          .flatMap((t) => { const c = metricCloudOf((t.settings as Record<string, unknown> | undefined)?.idleMetric); return c ? [[t.name as string, c]] : []; }))),
        updatedAt: doc !== 'unreadable' && typeof doc?.updatedAt === 'string' ? doc.updatedAt : null, updatedBy: doc !== 'unreadable' && typeof doc?.updatedBy === 'string' ? doc.updatedBy : null,
        ...(doc === 'unreadable' ? { error: 'settings.json is unreadable' } : {}),
      });
      if (method === 'GET') return reply(200, shownTypes(await readSettings()));
      await needAudited(identity, 'admin', 'types', 'organization');
      if (!globalSettings) throw new HttpError(404, 'not_found', 'no settings in this manager');
      const { types } = bodyOf(event);
      const problems = typesProblems(types, { idle: true, metric: 'any' });
      if (problems.length) throw new HttpError(400, 'bad_request', problems.join('; '));
      return audited(identity, 'types', 'organization', async () => {
        const found = await readSettings();
        if (found === 'unreadable') throw new HttpError(409, 'conflict', UNREADABLE_SETTINGS);
        const doc = found ?? {};
        const workloads = doc.workloads && typeof doc.workloads === 'object' && !Array.isArray(doc.workloads) ? doc.workloads as Record<string, unknown> : {};
        const { types: _replaced, ...others } = workloads;
        const list = types as { name: string }[];
        const next = { ...doc, workloads: { ...others, ...(list.length ? { types: list } : {}) }, updatedAt: new Date(now()).toISOString(), updatedBy: identity.email };
        await writeSettings(next, doc);
        return { result: typesChangeText(validTypes(workloads.types), list), response: reply(200, { ...shownTypes(next), note: 'routers apply it at their next check, within 5 minutes' }) };
      });
    }

    // What a level's defaults reach (settings at scale design §8): per setting, the workloads of its scope whose value comes
    // from that level or a level below, from the routers' last reports.
    if (resource === 'settings' && a === 'reach' && !b && method === 'GET') {
      need(identity, 'admin');
      const { level, name } = event.queryStringParameters ?? {};
      if (level !== 'organization' && level !== 'router' && level !== 'type') throw new HttpError(400, 'bad_request', 'level must be organization, router or type');
      if (level !== 'organization' && !name) throw new HttpError(400, 'bad_request', `name is required for a ${level}`);
      if (!fleet) throw new HttpError(404, 'not_found', 'no fleet in this manager');
      const all = await fleet.listWorkloads();
      const scope = level === 'organization' ? all : all.filter((w) => (level === 'router' ? w.router === name : w.type === name));
      return reply(200, reachOf(scope, level));
    }

    // The organization's waiting page (branded waiting page §12): the waitingPage key of settings.json, which every router
    // reads directly (a cached read, so within about a minute). The built-in roles read it, administrators set it; a custom page is theirs at every level.
    if (resource === 'settings' && a === 'waiting-page' && !b && (method === 'GET' || method === 'PUT' || method === 'DELETE')) {
      // The page's own author and date, apart from the hibernation default's (the file's updatedBy and updatedAt).
      const stamp = (stored: unknown) => {
        const own = (typeof stored === 'object' && stored !== null ? stored : {}) as { by?: unknown; at?: unknown };
        return { by: typeof own.by === 'string' ? own.by : null, at: typeof own.at === 'string' ? own.at : null };
      };
      if (method === 'GET') {
        const found = await readSettings();
        const doc = found === 'unreadable' ? null : found;
        const page = cleanPage(doc?.waitingPage);
        return reply(200, { page, warnings: pageWarnings(page), ...(page ? stamp(doc?.waitingPage) : stamp(null)), ...(found === 'unreadable' ? { error: 'settings.json is unreadable' } : {}) });
      }
      const clearing = method === 'DELETE';
      const name = clearing ? 'waiting-page-clear' : 'waiting-page';
      await needAudited(identity, 'admin', name, 'organization');
      if (!globalSettings) throw new HttpError(404, 'not_found', 'no settings in this manager');
      const page = clearing ? null : pageIn(bodyOf(event));
      if (page) {
        const problems = validatePage(page);
        if (problems.length) throw new HttpError(400, 'bad_request', problemsText(problems));
      }
      return audited(identity, name, 'organization', async () => {
        // The whole document is read and written back, as the hibernation default does: another key is kept, the last write wins.
        const found = await readSettings();
        if (found === 'unreadable') throw new HttpError(409, 'conflict', UNREADABLE_SETTINGS);
        const { waitingPage: before, ...kept } = found ?? {};
        const at = new Date(now()).toISOString();
        const written = { ...kept, ...(page ? { waitingPage: { ...page, by: identity.email, at } } : {}) };
        await writeSettings(written, found);
        return {
          result: pageText('organization', page, before),
          response: reply(200, { page, warnings: pageWarnings(page), ...(page ? { by: identity.email, at } : { by: null, at: null }), note: 'routers at 0.35.0 or later apply it within about a minute' }),
        };
      });
    }

    if (method === 'GET' && resource === 'alerts' && !a) {
      if (!alerts) return reply(200, { alarms: [], notifications: null });
      const builtIn = RANK[identity.role] >= RANK.viewer;
      const [open, { topicArn, subscriptions }, index] = await Promise.all([
        alerts.open(), alerts.subscriptions(), builtIn ? new Map<string, Record<string, string>>() : tagIndex(identity),
      ]);
      // Router, list and digest alarms are the built-in roles'; a workload's, whoever reads it.
      const shown = open.filter((alarm) => {
        const s = alarm.subject;
        if (builtIn) return s.kind !== 'router' || visible(identity, { account: s.account, region: s.region ?? '' });
        return s.kind === 'workload' && readsIn(identity, index, s.account, s.region, s.workloadId);
      });
      if (!builtIn) return reply(200, { alarms: shown.map(({ subject, level, since, problems }) => ({ ...subject, level, since, problems })), notifications: null });
      const confirmed = subscriptions.filter((x) => !x.pending).length;
      return reply(200, {
        alarms: shown.map(({ subject, level, since, problems }) => ({ ...subject, level, since, problems })),
        notifications: {
          topicArn, confirmed, pending: subscriptions.length - confirmed,
          ...(RANK[identity.role] >= RANK.admin ? { endpoints: subscriptions.map((x) => ({ protocol: x.protocol, endpoint: maskEndpoint(x.protocol, x.endpoint), pending: x.pending })) } : {}),
        },
      });
    }

    if (method === 'GET' && resource === 'routers' && !a) {
      const shown = routers.filter((r) => visible(identity, { account: accountOfRouter(r), region: r.region }));
      const [{ summaries, workloads }, listed] = await Promise.all([reports(), operations?.list() ?? []]);
      const silent = shown.filter((r) => !summaries.has(r));
      // A reporting router's row is its report's. A Google Cloud one behind the manager's release is asked for what its
      // upgrade needs, unless its answer is kept (a minute): among the same calls as the silent routers' rows, so within
      // their concurrency and deadline. One that does not answer has no verdict.
      const reported = new Map(shown.filter((r) => summaries.has(r)).map((r) => [r, reportingRow(r, summaries.get(r)!, workloads)]));
      const asked = [...reported].filter(([r, row]) => upgradeView(identity, r, row.version) === 'ask').map(([r]) => r);
      const answers = await each<Router, unknown>([...silent, ...asked], (r) => (summaries.has(r) ? askUpgrade(r) : routerRow(r, identity)), callTimeout);
      const called = answers.slice(0, silent.length) as PromiseSettledResult<Awaited<ReturnType<typeof routerRow>>>[];
      const upgradeOf = (router: Router, version: string | null) => {
        const at = asked.indexOf(router);
        const result = at < 0 ? undefined : answers[silent.length + at]!;
        // It did not answer (kept so): no verdict, or up to date for a router asked for its mark alone.
        if (result?.status === 'rejected') return upgradeKnown(identity, router, version);
        if (!result) return upgradeKnown(identity, router, version);
        // The version it has just answered, not its older report's (upgraded with the CLI since).
        const said = result.value as Awaited<ReturnType<typeof askUpgrade>>;
        return upgradeKnown(identity, router, said.version ?? version, said.answer);
      };
      // The install, upgrade or uninstall running on a router (the dashboard shows it in progress).
      const running = listed.filter((op) => op.status === 'running' && ADMIN_TYPES.has(op.type));
      const operationOf = (router: Router) => {
        const op = running.find((o) => o.target.account === accountOfRouter(router) && o.target.region === router.region);
        return op ? { operation: { id: op.id, type: op.type } } : {};
      };
      const lineOf = await summariesOf('router');
      const rows = shown.map((router) => {
        const summary = summaries.get(router);
        const line = lineOf(`${accountOfRouter(router)}#${router.region}`);
        if (!summary) {
          const result = called[silent.indexOf(router)]!;
          return { ...(result.status === 'fulfilled' ? result.value : { ...where(router), error: (result.reason as Error).message }), reporting: false, ...operationOf(router), ...line };
        }
        const row = reported.get(router)!;
        return { ...row, ...upgradeOf(router, row.version), ...operationOf(router), ...line };
      });
      return reply(200, { routers: rows, ...(routerVersion ? { available: { version: routerVersion } } : {}) });
    }
    if (resource === 'routers' && a) {
      const router = routerOf(a, identity);
      if (method === 'GET' && !b) {
        const details = await invokeNew(router, { action: 'router' }, 'router details') as { configuration?: Record<string, { source?: string }> };
        // A router cannot tell who installed it: one the manager installed has its configuration from the manager (its
        // router settings, in the blueprint), not from a Terraform of its own.
        const configuration = router.source === 'manager' && details?.configuration
          ? Object.fromEntries(Object.entries(details.configuration).map(([k, v]) => [k, v && typeof v === 'object' ? { ...v, source: 'manager' } : v]))
          : details?.configuration;
        const description = await descriptionOf({ kind: 'router', account: accountOfRouter(router), region: router.region });
        // A Google Cloud router's own `upgrade` answer gives way to the verdict made of it.
        const answered = router.cloud === 'gcp' ? keepUpgrade(router, details) : null;
        if (router.cloud === 'gcp') await settleUnfinished(router, answered);
        const upgrade = router.cloud === 'gcp' ? upgradeKnown(identity, router, (details as { router?: { version?: string } } | null)?.router?.version, answered) : {};
        return reply(200, { ...where(router), ...details, ...upgrade, ...(configuration ? { configuration } : {}), ...description });
      }
      if (method === 'GET' && b === 'description' && !action) return reply(200, await storedDescription({ kind: 'router', account: accountOfRouter(router), region: router.region }));
      if ((method === 'PUT' || method === 'DELETE') && b === 'description' && !action) {
        await needAudited(identity, 'admin', 'description', router.name);
        // The router is one of the manager's (routerOf above).
        return describeRoute(identity, event, { kind: 'router', account: accountOfRouter(router), region: router.region }, router.name, async () => {});
      }
      if (method === 'POST' && (b === 'pause' || b === 'resume') && !action) return pauseRoute(identity, event, router, b);
      if ((method === 'GET' || method === 'PUT' || method === 'DELETE') && b === 'waiting-page' && !action) return waitingPageRoute(identity, event, method, router);
      if (method === 'PUT' && b === 'settings' && !action) {
        await needAudited(identity, 'admin', 'router-settings', router.name);
        const settings = routerSettingsOf(bodyOf(event), cloudOfRouter(router));
        return audited(identity, 'router-settings', router.name, async () => {
          const result = await settingsCall(router, { settings }, identity.email);
          return { result: settingsText(settings, 'inherit'), response: reply(200, result) };
        });
      }
    }

    // The fleet's estimated savings (R9): the daily job's summary, one read.
    if (method === 'GET' && resource === 'savings' && !a) {
      // A failed read of the discounts never fails the summary (final review 2).
      const settings = fleet?.getSavingsSettings ? await fleet.getSavingsSettings().catch(() => null) : null;
      const summary = (await fleet?.getSavingsSummary?.()) ?? null;
      // A member: the sums of the workloads they read, from the job's per-workload days (whatever their grants cover).
      if (identity.role === 'member') {
        return reply(200, { summary: summary ? await readableSavings(identity, summary) : null, settings: settings ? { compute: settings.compute, databases: settings.databases } : null });
      }
      return reply(200, { summary: summary ? { ...summary, ...(summary.top ? { top: summary.top.map((w) => ({ ...w, ...cloudField(w.account) })) } : {}) } : null, settings });
    }
    // The discounts for commitments (R9.5): administrators set them, whole percentages from 0 to 90.
    if (method === 'PUT' && resource === 'savings' && a === 'settings' && !b) {
      need(identity, 'admin');
      if (!fleet?.putSavingsSettings || !fleet.getSavingsSettings) throw new HttpError(404, 'not_found', 'no savings in this manager');
      const body = bodyOf(event);
      const percent = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= DISCOUNT_MAX;
      if (!percent(body.compute) || !percent(body.databases)) throw new HttpError(400, 'bad_request', `compute and databases must be whole percentages from 0 to ${DISCOUNT_MAX}`);
      const discounts = { compute: body.compute as number, databases: body.databases as number };
      return audited(identity, 'savings-discounts', 'savings', async () => {
        await fleet.putSavingsSettings!(discounts, identity.email);
        // Seen at once by this container's figures; others within a minute and their figures' own time.
        discountsKept = { at: now(), value: discounts };
        statesKept.clear();
        // Answered with what was written (final review 5), not a read right after it.
        const settings = { ...discounts, updatedAt: new Date(now()).toISOString(), updatedBy: identity.email };
        return { result: `compute ${discounts.compute}%, databases ${discounts.databases}%`, response: reply(200, { settings }) };
      });
    }

    if (method === 'GET' && resource === 'workloads' && a === 'states' && !b) {
      const { rows } = await listAll(identity);
      return reply(200, await allStates(rows.filter((w) => visible(identity, { account: w.account as string | undefined, region: String(w.region ?? routers.find((r) => r.name === w.router)?.region ?? '') })
        && can(identity.grants, tagsOf(w), 'read'))));
    }

    if (method === 'GET' && resource === 'workloads' && !a) {
      const q = event.queryStringParameters ?? {};
      const { rows, errors, routerRows } = await listAll(identity);
      // Only what the caller reads, before any count: the counts match what is seen.
      const seen = rows.filter((w) => visible(identity, { account: w.account as string | undefined, region: String(w.region ?? routers.find((r) => r.name === w.router)?.region ?? '') })
        && can(identity.grants, tagsOf(w), 'read')).map((w): Record<string, unknown> => withAccess(identity, w));
      // Counts and 7-day totals of what the caller sees, whatever the filters (the Overview).
      const byState: Record<string, number> = {};
      const stats7d = { wakes: 0, ignored: 0, deferred: 0 };
      for (const w of seen) {
        byState[String(w.state)] = (byState[String(w.state)] ?? 0) + 1;
        const stats = w.stats7d as typeof stats7d | null | undefined;
        for (const k of ['wakes', 'ignored', 'deferred'] as const) stats7d[k] += stats?.[k] ?? 0;
      }
      const states = q.state ? q.state.split(',') : null;
      const text = q.q?.toLowerCase();
      // Needs attention: failed or waking, or paused (a pause is easy to forget).
      const attention = (w: Record<string, unknown>) => w.state === 'FAILED' || w.state === 'WAKING' || Boolean((w.pauses as unknown[] | undefined)?.length);
      // Tags: every key=value asked must be on the workload (the gateway joins a repeated parameter with commas).
      const wanted = tagFilter(q.tag);
      // One kind: an HTTP workload's row has none (vision standalone workloads design §6).
      if (q.kind !== undefined && q.kind !== 'http' && q.kind !== 'standalone') throw new HttpError(400, 'bad_request', 'kind must be http or standalone');
      const matching = seen.filter((w) => (!states || states.includes(String(w.state))) && (!q.router || w.router === q.router)
        && (!q.kind || (q.kind === 'standalone') === (w.kind === 'standalone'))
        && wanted.every(([key, value]) => tagsOf(w)[key] === value)
        && (!text || `${w.name ?? ''} ${w.workloadId}`.toLowerCase().includes(text)) && (q.attention !== '1' || attention(w)));
      // Pages: an opaque cursor (the offset); without a limit, every workload.
      const limit = q.limit ? Math.min(Math.max(Number(q.limit) || 0, 1), 1000) : matching.length;
      // From a cursor (the next page) or an offset (a page number).
      let start = 0;
      if (q.cursor) start = Number(Buffer.from(q.cursor, 'base64url').toString('utf8'));
      else if (q.offset) start = Number(q.offset);
      if (!Number.isInteger(start) || start < 0) throw new HttpError(400, 'bad_request', q.cursor ? 'invalid cursor' : 'invalid offset');
      const slice = matching.slice(start, start + limit);
      // The one line of each description, only for the rows the caller sees.
      const lineOf = await summariesOf('workload');
      const listed = slice.map((w): Record<string, unknown> => {
        const router = routers.find((r) => r.name === w.router);
        return { ...w, ...lineOf(`${String(w.account ?? (router ? accountOfRouter(router) : ''))}#${String(w.region ?? router?.region ?? '')}#${String(w.workloadId)}`) };
      });
      // A page's idle hours and requests over 7 days, from each workload's discovery candidate (its target group's, or its
      // backend service's on Google Cloud), and its time in each state over 7 days, from its history: when the Workloads view asks.
      const readAt = discovery ? idleDates(discovery.store) : null;
      const page = q.limit && (q.idle === '1' || q.states === '1') ? await Promise.all(listed.map(async (w) => {
        const router = routers.find((r) => r.name === w.router);
        const candidateId = q.idle === '1' ? candidateIdOf(w, String(w.account ?? (router ? accountOfRouter(router) : '')), String(w.region ?? router?.region ?? '')) : null;
        const [c, states] = await Promise.all([
          discovery && candidateId ? discovery.store.getCandidate(candidateId).catch(() => null) : null,
          q.states === '1' && router ? statesOf(String(w.account ?? accountOfRouter(router)), String(w.region ?? router.region), String(w.workloadId), w) : undefined,
        ]);
        return { ...w, ...(readAt ? await idleOf(c, readAt) : {}), ...states };
      })) : listed;
      const cursor = start + limit < matching.length ? Buffer.from(String(start + limit)).toString('base64url') : null;
      // The routers' rows and errors are the built-in roles'.
      const builtIn = RANK[identity.role] >= RANK.viewer;
      return reply(200, { workloads: page, total: matching.length, byState, stats7d, cursor, errors: builtIn ? errors : [], ...(builtIn && q.routers === '1' ? { routers: routerRows() } : {}) });
    }

    if (resource === 'workloads' && a && b) {
      // A member cannot tell an unknown router, a malformed id or a workload they do not read apart.
      const member = identity.role === 'member';
      let router: Router;
      let id: string;
      try {
        id = workloadId(b);
        router = routerOf(a, identity);
      } catch (err) {
        if (member && err instanceof HttpError && (err.statusCode === 404 || err.statusCode === 400)) throw new HttpError(404, 'not_found', `unknown workload: ${decoded(b)}`);
        if (member && err instanceof URIError) throw new HttpError(404, 'not_found', `unknown workload: ${b}`);
        throw err;
      }
      // Where its tags are read, when the caller's grants do not cover every workload: a router that reports, from its
      // summary in the fleet; one that does not, live from the router (its status), never from a stale fleet item.
      let summaryKept: WorkloadSummary | null | undefined;
      const summaryNow = async () => {
        if (summaryKept === undefined) summaryKept = fleet ? await fleet.getWorkload(accountOfRouter(router), router.region, id).catch(() => null) : null;
        return summaryKept;
      };
      let statusKept: Promise<object | null> | undefined;
      const statusNow = () => (statusKept ??= invoke(router, { action: 'status', workloadId: id }) as Promise<object | null>);
      let reportingKept: boolean | undefined;
      const reportsNow = async () => {
        if (reportingKept === undefined) {
          const own = fleet ? (await fleet.listRouters().catch(() => [] as RouterSummary[])).find((x) => x.account === accountOfRouter(router) && x.region === router.region) : undefined;
          reportingKept = !!own && reporting(own, now());
        }
        return reportingKept;
      };
      let tagsKept: Record<string, string> | undefined;
      // A member whose tags cannot be read (a silent router failing) learns nothing of the router: the same 404.
      const tagsNow = async () => (tagsKept ??= await (async () => tagsOf(await reportsNow() ? await summaryNow() : await statusNow()))().catch((err) => {
        if (member) throw new HttpError(404, 'not_found', `unknown workload: ${id}`);
        throw err;
      }));
      // An unreadable workload does not exist for the caller; a readable one without the permission is refused, audited.
      const guarded = (method === 'GET' && (!action || action === 'history' || action === 'idle-window' || action === 'activity' || action === 'description' || action === 'waiting-page')) || (method === 'POST' && ['wake', 'nap', 'pause', 'resume'].includes(action ?? '')) || ((method === 'PUT' || method === 'DELETE') && action === 'schedule');
      if (guarded && !everyWorkload(identity, 'read') && !can(identity.grants, await tagsNow(), 'read')) throw new HttpError(404, 'not_found', `unknown workload: ${id}`);
      const allow = async (name: string, permission: Permission) => permit(identity, name, `${router.name}/${id}`, everyWorkload(identity, permission) ? undefined : await tagsNow(), permission);
      // Its description alone, from the manager's store: read while its router cannot be reached.
      if (method === 'GET' && action === 'description' && !parts[4]) return reply(200, await storedDescription({ kind: 'workload', account: accountOfRouter(router), region: router.region, id }));
      // Its state history over the last days (R8), from the manager's store: never the router.
      if (method === 'GET' && action === 'history' && !parts[4]) {
        const days = Number(event.queryStringParameters?.days ?? 7);
        if (!Number.isInteger(days) || days < 1 || days > 31) throw new HttpError(400, 'bad_request', 'days must be a whole number from 1 to 31');
        if (!fleet?.listHistory || !fleet.historyBefore) throw new HttpError(404, 'not_found', 'no state history in this manager');
        const t = now();
        const [from, to] = [new Date(t - days * 86_400_000).toISOString(), new Date(t).toISOString()];
        const account = accountOfRouter(router);
        const { view, before, entries, truncated } = await historyOf(account, router.region, id, from, to, () => fleet.getWorkload(account, router.region, id));
        // The estimate never fails the history (review I4): without it, the card shows the history alone.
        const priced = savings
          ? await discountsOf().then((discounts) => savingsOf(view.phases, { hourly: (item) => savings.hourly(router.region, item, discounts), baseline: savings.baseline })
            .then((r) => ({ ...r, baseline: savings.baseline, ...(anyDiscount(discounts) ? { discounts } : {}) }))).catch(() => undefined)
          : undefined;
        const withCloud = <T extends { account: string }>(row: T) => ({ ...row, ...cloudField(row.account) });
        return reply(200, { ...view, before: before ? withCloud(before) : before, entries: entries.map(withCloud), truncated, ...(priced ? { savings: priced } : {}) });
      }
      // Its idle window advice (R10): its last 14 days of requests replayed against idle windows, priced as its savings;
      // kept a day, or until its idle window changes.
      if (method === 'GET' && action === 'idle-window' && !parts[4]) {
        if (!fleet?.listHistory || !fleet.historyBefore || !idleRequests) throw new HttpError(404, 'not_found', 'no idle window advice in this manager');
        const account = accountOfRouter(router);
        const summary = await fleet.getWorkload(account, router.region, id);
        // The target its requests are read from: AWS's target group, or a Google Cloud row's services, URL map and load balancer.
        const target = !summary ? null : cloudOf(account) === 'gcp'
          ? (typeof summary.backendService === 'string' && typeof summary.wakerBackendService === 'string' && typeof summary.urlMap === 'string' && summary.lb
            ? {
              // The row names them, as the router does: their paths are built in the scope of the workload's load balancer (the
              // waker's service is created beside the workload's, in the same URL map); a path is kept as it is.
              backendService: googleServicePath(account, 'backendServices', summary.backendService, summary.lb, summary.region),
              wakerBackendService: googleServicePath(account, 'backendServices', summary.wakerBackendService, summary.lb, summary.region),
              urlMap: googleServicePath(account, 'urlMaps', summary.urlMap, summary.lb, summary.region), lb: summary.lb,
            } : null)
          : typeof summary.targetGroupArn === 'string' ? { targetGroupArn: summary.targetGroupArn } : null;
        if (!summary || !target) throw new HttpError(404, 'not_found', `unknown workload: ${id}`);
        const idle = (summary.settings as { idleMinutes?: unknown } | undefined)?.idleMinutes;
        const current = typeof idle === 'number' && idle > 0 ? idle : DEFAULT_IDLE_MINUTES;
        const kept = await fleet.getIdleWindow?.(account, router.region, id).catch(() => null);
        // One kept by an earlier build has no `estimated` on AWS: false there.
        if (kept && kept.current === current) return reply(200, { ...kept, estimated: kept.estimated ?? false });
        let requests: Awaited<ReturnType<IdleRequests>>;
        try {
          requests = await idleRequests(account, router.region, target, IDLE_DAYS);
        } catch (err) {
          throw new HttpError(502, 'requests_unreadable', (err as Error).message);
        }
        const t = now();
        const [month, period, routerSummary, discounts] = await Promise.all([
          historyOf(account, router.region, id, new Date(t - COSTS_DAYS * DAY_MS).toISOString(), new Date(t).toISOString(), async () => summary),
          historyOf(account, router.region, id, requests.from, requests.to, async () => summary),
          fleet.listRouters().then((all) => all.find((r) => r.account === account && r.region === router.region) ?? null).catch(() => null),
          savings ? discountsOf().catch(() => null) : null,
        ]);
        // What the latest nap stopped, priced as the workload's costs: without prices, the advice is in hours.
        const last = [...month.view.phases].reverse().find((p) => p.state === 'ASLEEP' && p.stopped);
        const advice = await idleWindowAdvice({
          requests, current, checkMinutes: checkMinutesOf(routerSummary?.checkSchedule ?? null), wakeMs: month.view.wakes.medianMs,
          startAsleep: period.view.phases[0]?.state === 'ASLEEP', actualWakes: period.view.wakes.count,
          // The real wakes are compared from when the history knows the period (onboarded during it: later; capped: never).
          actualFrom: period.truncated ? null : period.view.phases.find((p) => p.state !== 'UNKNOWN')?.from ?? null,
          stopped: savings && discounts ? last?.stopped ?? null : null,
          hourly: (item) => (savings && discounts ? savings.hourly(router.region, item, discounts).catch(() => null) : Promise.resolve(null)),
          baseline: savings?.baseline ?? { kind: 'always' }, wakerTargetGroup: requests.wakerTargetGroupArn !== null || Boolean(requests.wakerBackendService), estimated: cloudOf(account) === 'gcp', now: t,
        });
        await fleet.putIdleWindow?.(account, router.region, id, advice).catch(() => undefined);
        return reply(200, advice);
      }
      // A standalone workload's Activity history (vision standalone workloads design §6, §7): its signals over 7 days, read with
      // the router's queries from its status by the discovery function, each one's 5-minute values, its hours asleep, and the idle
      // window advice replayed on them from 5 minutes to 24 hours (a busy point is activity and, after a nap, a start). Kept a day,
      // or until its settings change. A failed read is a 502: never an idle week.
      if (method === 'GET' && action === 'activity' && !parts[4]) {
        if (!fleet?.listHistory || !fleet.historyBefore || !idleActivity) throw new HttpError(404, 'not_found', 'no activity history in this manager');
        const account = accountOfRouter(router);
        const status = await statusNow() as { kind?: string; resourceArn?: string; resource?: string; backends?: ActivityBackend[]; settings?: Record<string, unknown>; settingsFrom?: Record<string, string> } | null;
        if (status?.kind !== 'standalone') throw new HttpError(404, 'not_found', `workload ${id} is an HTTP workload: its requests are on its idle window card`);
        const settings = status.settings ?? {};
        // On Google Cloud (plan 5): the router's reads, planned by the discovery step once it read a group's VMs; here, whether any
        // signal applies.
        const google = router.cloud === 'gcp';
        const googleBackends = ((status.backends ?? []) as (ActivityBackend & { location?: string })[]).map(({ kind, id: name, location, companion }) => ({ kind, id: name, ...(location ? { location } : {}), ...(companion ? { companion } : {}) })) as GoogleBackend[];
        let plan: { signals: PlannedSignal[]; queries: ActivityQuery[] } = google
          ? { signals: googleActivityPlan(googleBackends, settings as never, account).signals, queries: [] }
          : activityPlan(status.backends ?? [], settings as ActivitySettings);
        const current = typeof settings.idleMinutes === 'number' ? settings.idleMinutes : STANDALONE_IDLE_MINUTES;
        const key = JSON.stringify([status.resourceArn ?? status.resource, settings, google ? googleBackends : plan.queries]);
        const kept = await fleet.getActivity?.(account, router.region, id).catch(() => null) as { key?: string; answer?: unknown } | null | undefined;
        if (kept?.key === key && kept.answer) return reply(200, kept.answer);
        const signalsOf = (values: { signal: string; values: (number | null)[] }[]) => plan.signals.map((s: PlannedSignal) => ({
          signal: s.signal, below: s.below, applies: s.applies, ...(s.reason ? { reason: s.reason } : {}),
          from: status.settingsFrom?.[{ cpu: 'idleCpuPercent', network: 'idleNetworkBytes', metric: 'idleMetric' }[s.signal]] ?? 'default',
          values: values.find((v) => v.signal === s.signal)?.values ?? [],
        }));
        if (!plan.signals.some((s) => s.applies)) return reply(200, { signals: signalsOf([]), asleep: [], advice: null, reason: 'no idle signal applies: it naps on its schedule and on people\'s word only' });
        let read: Awaited<ReturnType<IdleActivity>>;
        try {
          read = await idleActivity(account, router.region, google ? { cloud: 'gcp', backends: googleBackends, settings } : plan.queries, ACTIVITY_DAYS);
        } catch (err) {
          throw new HttpError(502, 'metrics_unreadable', `the metrics could not be read: ${(err as Error).message}`);
        }
        if (google && read.signals) plan = { signals: read.signals, queries: [] };
        const t = now();
        const summary = () => fleet.getWorkload(account, router.region, id).catch(() => null);
        const [month, period, routerSummary, discounts] = await Promise.all([
          historyOf(account, router.region, id, new Date(t - COSTS_DAYS * DAY_MS).toISOString(), new Date(t).toISOString(), summary),
          historyOf(account, router.region, id, read.from, read.to, summary),
          fleet.listRouters().then((all) => all.find((r) => r.account === account && r.region === router.region) ?? null).catch(() => null),
          savings ? discountsOf().catch(() => null) : null,
        ]);
        const phases = period.view.phases;
        const values = signalValues(plan.signals, read);
        // Every time but its naps counts as awake (a time its history does not know too): a missing point is then activity.
        const requests = busyMinutes(plan.signals, values, read, phases.filter((p) => p.state !== 'ASLEEP').map((p) => ({ from: p.from, to: p.to })));
        const last = [...month.view.phases].reverse().find((p) => p.state === 'ASLEEP' && p.stopped);
        const { hours: _hours, ...advice } = await idleWindowAdvice({
          requests, current, checkMinutes: checkMinutesOf(routerSummary?.checkSchedule ?? null), wakeMs: month.view.wakes.medianMs,
          startAsleep: phases[0]?.state === 'ASLEEP', actualWakes: period.view.wakes.count,
          actualFrom: period.truncated ? null : phases.find((p) => p.state !== 'UNKNOWN')?.from ?? null,
          stopped: savings && discounts ? last?.stopped ?? null : null,
          hourly: (item) => (savings && discounts ? savings.hourly(router.region, item, discounts).catch(() => null) : Promise.resolve(null)),
          baseline: savings?.baseline ?? { kind: 'always' }, wakerTargetGroup: false, estimated: false, now: t, windows: STANDALONE_WINDOWS, recommendable: STANDALONE_RECOMMENDABLE,
        });
        const answer = { from: read.from, to: read.to, signals: signalsOf(values), asleep: phases.filter((p) => p.state === 'ASLEEP').map((p) => ({ from: p.from, to: p.to })), advice };
        await fleet.putActivity?.(account, router.region, id, { key, answer }).catch(() => undefined);
        return reply(200, answer);
      }
      if (method === 'GET' && !action) {
        // Its link comes from its summary (the router's status has none): one read, not the whole list.
        const [status, summary] = await Promise.all([
          statusNow(),
          fleet ? fleet.getWorkload(accountOfRouter(router), router.region, id).catch(() => null) : null,
        ]);
        // The bar of its header, as on a Workloads row: its time in each state, and its idle hours from discovery.
        const candidateId = summary ? candidateIdOf(summary, accountOfRouter(router), summary.region) : null;
        const [states, c] = await Promise.all([
          statesOf(accountOfRouter(router), router.region, id, summary),
          discovery && candidateId ? discovery.store.getCandidate(candidateId).catch(() => null) : null,
        ]);
        const access = withAccess(identity, (((await reportsNow()) ? summary : status) ?? {}) as object);
        const description = await descriptionOf({ kind: 'workload', account: accountOfRouter(router), region: router.region, id });
        return reply(200, {
          ...description,
          // Its account and region: the ARNs of its backends and targets.
          ...(status as object), ...('tags' in access ? { tags: access.tags } : {}), can: access.can, ...(accountOfRouter(router) ? { account: accountOfRouter(router) } : {}), ...cloudField(accountOfRouter(router)), region: router.region,
          // A standalone workload has no URL (absent, not null).
          ...((status as { kind?: unknown } | null)?.kind === 'standalone' || summary?.kind === 'standalone' ? {} : { url: (summary?.url as string | null | undefined) ?? null }), ...states,
          ...(discovery ? await idleOf(c, idleDates(discovery.store)) : {}),
        });
      }
      if (method === 'POST' && action === 'nap' && !parts[4]) {
        await allow('nap', 'nap');
        return audited(identity, 'nap', `${router.name}/${id}`, async () => {
          // The router refuses at once a nap it would skip (paused, not awake); an older router naps asynchronously.
          let answer: { requested?: boolean; reason?: string } | null;
          try {
            answer = await invoke(router, { action: 'request-nap', workloadId: id, by: identity.email }) as typeof answer;
          } catch (err) {
            if (!unknownAction(err, 'request-nap')) throw err;
            await invoke(router, { action: 'nap', workloadId: id }, { async: true });
            answer = { requested: true };
          }
          if (!answer?.requested) throw new HttpError(409, 'conflict', answer?.reason ?? 'nap refused');
          return { result: 'requested', response: reply(202, { accepted: true }) };
        });
      }
      if (method === 'POST' && (action === 'pause' || action === 'resume') && !parts[4]) return pauseRoute(identity, event, router, action, id, (permission) => allow(action, permission));
      if (method === 'POST' && action === 'rename' && !parts[4]) {
        need(identity, 'operator');
        const name = nameOf(bodyOf(event).name, { required: true })!;
        return audited(identity, 'rename', `${router.name}/${id}`, async () => {
          try {
            const result = await invoke(router, { action: 'rename', workloadId: id, name, by: identity.email }) as { workloadId: string; name: string };
            return { result: result.name, response: reply(200, result) };
          } catch (err) {
            if (unknownAction(err, 'rename')) throw new HttpError(409, 'conflict', `router ${router.name} too old to rename, upgrade it to 0.20.0 or later`);
            if (err instanceof RouterError && err.message.includes('written by Terraform')) throw new HttpError(409, 'conflict', err.message);
            if (err instanceof RouterError && err.message.startsWith('workload not configured')) throw new HttpError(404, 'not_found', err.message);
            throw err;
          }
        });
      }
      if ((method === 'PUT' || method === 'DELETE') && action === 'description' && !parts[4]) {
        await needAudited(identity, 'operator', 'description', `${router.name}/${id}`);
        // Known as its tags are read: a router that reports, from its summary in the fleet (a workload its first check
        // has not reached yet is not); one that does not, from its status.
        return describeRoute(identity, event, { kind: 'workload', account: accountOfRouter(router), region: router.region, id }, `${router.name}/${id}`, async () => {
          if (await reportsNow()) {
            if ((await summaryNow()) === null) throw new HttpError(404, 'not_found', `workload ${id} is not known to the manager yet (its router reports it within 5 minutes)`);
            return;
          }
          try {
            await statusNow();
          } catch (err) {
            if (err instanceof RouterError && err.message.startsWith('workload not configured')) throw new HttpError(404, 'not_found', err.message);
            throw err;
          }
        });
      }
      if ((method === 'GET' || method === 'PUT' || method === 'DELETE') && action === 'waiting-page' && !parts[4]) {
        // A standalone workload has none (the router's refusal, said before calling it).
        if ((await summaryNow())?.kind === 'standalone') throw new HttpError(409, 'conflict', `workload ${id} is a standalone workload: it has no waiting page`);
        return waitingPageRoute(identity, event, method, router, id);
      }
      if (method === 'PUT' && action === 'settings' && !parts[4]) {
        await needAudited(identity, 'operator', 'workload-settings', `${router.name}/${id}`);
        // Its kind from its row: the other kind's keys are refused in the router's words (none known: the router decides).
        const row = await summaryNow();
        const settings = workloadSettingsOf(bodyOf(event), cloudOfRouter(router), row ? (row.kind === 'standalone' ? 'standalone' : 'http') : null);
        return audited(identity, 'workload-settings', `${router.name}/${id}`, async () => {
          const result = await settingsCall(router, { workloadId: id, settings }, identity.email);
          return { result: workloadSettingsText(settings), response: reply(200, result) };
        });
      }
      if (method === 'PUT' && action === 'tags' && !parts[4]) {
        need(identity, 'admin');
        const tags = bodyOf(event).tags;
        const problem = tagsProblem(tags);
        if (problem) throw new HttpError(400, 'bad_request', problem);
        const shown = Object.entries(tags as Record<string, string>).map(([k, v]) => `${k}=${v}`).join(', ');
        return audited(identity, 'tag', `${router.name}/${id}`, async () => {
          try {
            const result = await invoke(router, { action: 'tag', workloadId: id, tags, by: identity.email }) as { workloadId: string; tags: Record<string, string> };
            // The fleet item follows at once (the router's next check would only say so in minutes): a member's grants
            // judge the new tags straight away. The retag stands whatever this write does.
            await fleet?.putWorkloadTags?.(accountOfRouter(router), router.region, id, result?.tags ?? tags as Record<string, string>).catch((err: Error) => {
              console.error(JSON.stringify({ level: 'error', event: 'TagsNotStored', router: router.name, workloadId: id, error: err.message }));
            });
            return { result: shown ? [...shown].slice(0, 300).join('') : 'no tags', response: reply(200, result) };
          } catch (err) {
            if (unknownAction(err, 'tag')) throw new HttpError(409, 'conflict', `router ${router.name} too old to set tags, upgrade it to 0.30.0 or later`);
            if (err instanceof RouterError && err.message.includes('written by Terraform')) throw new HttpError(409, 'conflict', err.message);
            if (err instanceof RouterError && err.message.startsWith('workload not configured')) throw new HttpError(404, 'not_found', err.message);
            throw err;
          }
        });
      }
      // A weekly schedule of awake and nap windows (routers 0.31.0): whoever may both wake and nap the workload; the
      // router checks it and names what is wrong, which is a 400 here.
      if ((method === 'PUT' || method === 'DELETE') && action === 'schedule' && !parts[4]) {
        const clearing = method === 'DELETE';
        const name = clearing ? 'schedule-clear' : 'schedule';
        await allow(name, 'wake');
        await allow(name, 'nap');
        const schedule = clearing ? undefined : bodyOf(event);
        return audited(identity, name, `${router.name}/${id}`, async () => {
          try {
            if (clearing) {
              const result = await invoke(router, { action: 'clear-schedule', workloadId: id, by: identity.email }) as { cleared?: boolean };
              return { result: result?.cleared ? 'cleared' : 'none set', response: reply(200, result) };
            }
            const result = await invoke(router, { action: 'schedule', workloadId: id, schedule, by: identity.email }) as { problems?: string[] };
            if (Array.isArray(result?.problems) && result.problems.length) throw new HttpError(400, 'bad_request', result.problems.join('; '));
            const windows = Array.isArray(schedule!.windows) ? schedule!.windows.length : 0;
            const maxNap = Number((schedule as { maxNapDays?: unknown }).maxNapDays);
            const join = (schedule as { joinMinutes?: unknown }).joinMinutes;
            const text = windows ? `${windows} windows, ${String(schedule!.timeZone ?? '').slice(0, 64)}` : `maximum nap ${Number.isFinite(maxNap) ? maxNap : '?'} days`;
            return { result: isJoinMinutes(join) ? `${text}, ${joinText(join, '')}` : text, response: reply(200, result) };
          } catch (err) {
            if (unknownAction(err, clearing ? 'clear-schedule' : 'schedule')) throw new HttpError(409, 'conflict', `router ${router.name} too old for schedules, upgrade the router to 0.31.0 or later`);
            if (err instanceof RouterError && err.message.startsWith('workload not configured')) throw new HttpError(404, 'not_found', err.message);
            throw err;
          }
        });
      }
      if (method === 'POST' && action === 'wake' && !parts[4]) {
        await allow('wake', 'wake');
        return audited(identity, 'wake', `${router.name}/${id}`, async () => {
          const result = await invoke(router, { action: 'force-wake', workloadId: id, by: identity.email }) as { state?: string };
          return { result: result?.state ?? 'done', response: reply(200, result) };
        });
      }
    }

    if (resource === 'operations' && operations && !b) {
      const response = await operationsRoute(method, a, identity, event, operations);
      if (response) return response;
    }

    if (resource === 'exclusions' && discovery && !b) {
      const response = await exclusionsRoute(method, a, identity, event, discovery);
      if (response) return response;
    }

    if (resource === 'discovery' && a === 'google' && google && !b) {
      const response = await googleRoute(method, identity, event, google);
      if (response) return response;
    }

    if (resource === 'discovery' && discovery && !b) {
      const response = await discoveryRoute(method, a, identity, event, discovery);
      if (response) return response;
    }

    if (method === 'GET' && resource === 'audit' && !a) {
      need(identity, 'admin');
      return reply(200, { entries: await audit.list() });
    }

    if (resource === 'update' && !b) {
      need(identity, 'admin');
      if (method === 'GET' && !a) return reply(200, update ? await update.state() : { installedWithCli: false, version, env: install?.env ?? '', region: install?.region ?? '' });
      if (a === 'check' && (method === 'GET' || method === 'PUT')) {
        if (!fleet?.getUpdateCheck || !fleet.putUpdateCheck || !fleet.getUpdateResult) throw new HttpError(404, 'not_found', 'no update check in this manager');
        // newer: the banner's condition, judged against the version running now (an update since the check, or the check
        // turned off, leaves an old result stale).
        const view = (check: UpdateCheck, result: UpdateResult | null) => ({
          ...check, newer: check.enabled && !!result?.latest && VERSION.test(result.latest) && compareVersions(result.latest, version) > 0, result,
        });
        if (method === 'GET') return reply(200, view(await fleet.getUpdateCheck(), await fleet.getUpdateResult()));
        const body = bodyOf(event);
        if (typeof body.enabled !== 'boolean' || typeof body.alert !== 'boolean') throw new HttpError(400, 'bad_request', 'enabled and alert must be true or false');
        if (body.alert && !body.enabled) throw new HttpError(400, 'bad_request', 'the alert needs the daily check turned on');
        const check = { enabled: body.enabled, alert: body.alert };
        return audited(identity, 'update-check', 'update', async () => {
          await fleet.putUpdateCheck!({ ...check, updatedBy: identity.email });
          // Answered with what was written, as the discounts are.
          const saved = { ...check, updatedAt: new Date(now()).toISOString(), updatedBy: identity.email };
          return { result: [check.enabled ? 'enabled' : 'disabled', ...(check.alert ? ['alert'] : [])].join(', '), response: reply(200, view(saved, await fleet.getUpdateResult!())) };
        });
      }
      if (method === 'GET' && a === 'available') return reply(200, { count: update ? await update.available() : 0 });
      if (update && method === 'GET' && a === 'changes') {
        const to = event.queryStringParameters?.to;
        if (!to) throw new HttpError(400, 'bad_request', 'to is required');
        return reply(200, await update.changes(to));
      }
      if (update && method === 'POST' && a === 'plan') {
        const target = bodyOf(event).version;
        if (typeof target !== 'string') throw new HttpError(400, 'bad_request', 'version is required');
        return audited(identity, 'update-plan', target, async () => {
          const pending = await update.plan(target, identity.email);
          return { result: 'requested', response: reply(202, pending) };
        });
      }
      if (update && method === 'POST' && a === 'apply') {
        const planBuild = bodyOf(event).planBuild;
        if (typeof planBuild !== 'string') throw new HttpError(400, 'bad_request', 'planBuild is required');
        return audited(identity, 'update-apply', planBuild, async () => {
          const pending = await update.apply(planBuild, identity.email);
          return { result: 'requested', response: reply(202, pending), target: pending.version };
        });
      }
    }

    if (resource === 'groups' && users && fleet?.listGroups && fleet.putGroup && fleet.deleteGroup) {
      const response = await groupsRoute(method, a, !b, identity, event, users, fleet as GroupsFleet);
      if (response) return response;
    }

    if (resource === 'users' && users) {
      need(identity, 'admin');
      if (method === 'GET' && !a) {
        // Only the groups Dormeto keeps; the pool's other groups are none of its business.
        const managed = new Set((await fleet?.listGroups?.() ?? []).map((g) => g.name));
        return reply(200, { users: (await users.list()).map((u) => ({ ...u, groups: u.groups.filter((g) => managed.has(g)) })) });
      }
      if (method === 'POST' && !a) {
        const body = bodyOf(event);
        const email = String(body.email ?? '').trim().toLowerCase();
        if (!EMAIL.test(email)) throw new HttpError(400, 'bad_request', 'valid email required');
        const role = roleIn(body);
        const groups = body.groups === undefined ? [] : await knownGroups(body.groups);
        return audited(identity, 'invite', email, async () => {
          const { invitation } = await users.invite(email, role, groups);
          return { result: `${role}, ${invitation}${groups.length ? `, groups ${groups.join(', ')}` : ''}`, response: reply(201, { email, role, ...(groups.length ? { groups } : {}), invitation }) };
        });
      }
      const email = decodeURIComponent(a ?? '').toLowerCase();
      if (a && !EMAIL.test(email)) throw new HttpError(400, 'bad_request', `invalid email: ${email}`);
      // An administrator never demotes or disables themselves: the last admin could lock everybody out.
      const notSelf = () => {
        if (email === identity.email.toLowerCase()) throw new HttpError(409, 'conflict', 'you cannot change your own account');
      };
      // Nor does anybody, an IAM caller included, leave the manager with no enabled administrator.
      const notLastAdmin = async () => {
        const all = await users.list();
        if (all.some((u) => u.email.toLowerCase() === email && u.role === 'admin' && u.enabled) && !all.some((u) => u.email.toLowerCase() !== email && u.role === 'admin' && u.enabled)) {
          throw new HttpError(409, 'conflict', 'the last administrator: give the admin role to another user first');
        }
      };
      if (method === 'POST' && b === 'mfa' && action === 'reset') {
        notSelf();
        return audited(identity, 'mfa-reset', email, async () => {
          const { tokenDeleted } = await users.resetMfa(email);
          return { result: tokenDeleted ? 'reset, authenticator deleted' : 'reset, no authenticator deleted', response: reply(200, { email, mfa: false, tokenDeleted }) };
        });
      }
      if (method === 'POST' && b === 'resend' && !action) {
        return audited(identity, 'resend', email, async () => ({ result: 'sent', response: reply(200, await users.resend(email)) }));
      }
      if (method === 'PUT' && b === 'groups' && !action) {
        const groups = await knownGroups(bodyOf(event).groups);
        const managed = (await fleet?.listGroups?.() ?? []).map((g) => g.name);
        return audited(identity, 'user-groups', email, async () => {
          await users.setGroups(email, groups, managed);
          return { result: groups.length ? groups.join(', ') : 'no groups', response: reply(200, { email, groups }) };
        });
      }
      if (method === 'PUT' && b === 'role' && !action) {
        notSelf();
        const role = roleIn(bodyOf(event));
        if (role !== 'admin') await notLastAdmin();
        return audited(identity, 'role', email, async () => {
          await users.setRole(email, role);
          return { result: role, response: reply(200, { email, role }) };
        });
      }
      if (method === 'POST' && (b === 'disable' || b === 'enable') && !action) {
        notSelf();
        if (b === 'disable') await notLastAdmin();
        return audited(identity, b, email, async () => {
          await users.setEnabled(email, b === 'enable');
          return { result: 'done', response: reply(200, { email, enabled: b === 'enable' }) };
        });
      }
    }

    throw new HttpError(404, 'not_found', `no route for ${method} /${identity.via === 'iam' ? 'iam' : 'api'}/${parts.join('/')}`);
  }

  // The custom groups named in a request: an array of existing groups, once each.
  async function knownGroups(raw: unknown): Promise<string[]> {
    if (!Array.isArray(raw) || !raw.every((g) => typeof g === 'string')) throw new HttpError(400, 'bad_request', 'groups must be a list of group names');
    const names = [...new Set(raw as string[])];
    if (names.length === 0) return names;
    const known = new Set((await fleet?.listGroups?.() ?? []).map((g) => g.name));
    const unknown = names.find((g) => !known.has(g));
    if (unknown !== undefined) throw new HttpError(400, 'bad_request', `unknown group: ${unknown}`);
    return names;
  }

  // The custom groups (R11): grants in the fleet store, the group itself in Cognito (members come in the token). Every
  // write makes this instance read the grants again at once.
  type GroupsFleet = Required<Pick<NonNullable<typeof fleet>, 'listGroups' | 'putGroup' | 'deleteGroup'>>;
  async function groupsRoute(method: string, name: string | undefined, plain: boolean, identity: Identity, event: ApiEvent, svc: UsersService, store: GroupsFleet): Promise<ApiResponse | null> {
    if (!plain) return null;
    if (!(method === 'GET' || method === 'POST' || method === 'PUT' || method === 'DELETE') || (method === 'GET' || method === 'POST') !== !name) return null;
    need(identity, 'admin');
    if (method === 'GET') return reply(200, { groups: await store.listGroups() });
    const body = method === 'DELETE' ? {} : bodyOf(event);
    const checked = (current: { description: string; grants: Group['grants'] }) => {
      if (body.description !== undefined && (typeof body.description !== 'string' || [...body.description].length > GROUP_DESCRIPTION_MAX)) throw new HttpError(400, 'bad_request', `description: at most ${GROUP_DESCRIPTION_MAX} characters`);
      if (body.grants !== undefined) {
        const problem = grantsProblem(body.grants);
        if (problem) throw new HttpError(400, 'bad_request', problem);
      }
      return { description: (body.description as string | undefined)?.trim() ?? current.description, grants: (body.grants as Group['grants'] | undefined) ?? current.grants };
    };
    const written = (group: Pick<Group, 'name' | 'description' | 'grants'>): Group => ({ ...group, updatedAt: new Date(now()).toISOString(), updatedBy: identity.email });

    if (method === 'POST') {
      const groupName = body.name;
      const problem = groupNameProblem(groupName);
      if (problem) throw new HttpError(400, 'bad_request', problem);
      const next = checked({ description: '', grants: [] });
      const stored = await store.listGroups();
      if (stored.some((g) => g.name === groupName)) throw new HttpError(409, 'conflict', `group ${groupName} already exists`);
      // The pool's groups count too, the ones made by hand included.
      if (new Set([...stored.map((g) => g.name), ...await svc.groupNames()]).size >= GROUPS_MAX) throw new HttpError(400, 'bad_request', `at most ${GROUPS_MAX} groups`);
      const group = written({ name: groupName as string, ...next });
      return audited(identity, 'group-create', group.name, async () => {
        let adopted = false;
        try {
          ({ adopted } = await svc.createGroup(group.name, group.description));
          await store.putGroup({ ...group, updatedBy: identity.email });
        } finally {
          groupGrants.changed();
        }
        return { result: `${plural(group.grants.length, 'grant')}${adopted ? ', adopted an existing Cognito group' : ''}`, response: reply(201, { group }) };
      });
    }

    const current = (await store.listGroups()).find((g) => g.name === name);
    if (!current) throw new HttpError(404, 'not_found', `unknown group: ${name}`);
    if (method === 'DELETE') {
      return audited(identity, 'group-delete', current.name, async () => {
        try {
          // The Cognito group first: when it fails nothing changed, and a retry finds the grants still there.
          await svc.deleteGroup(current.name);
          await store.deleteGroup(current.name);
        } finally {
          groupGrants.changed();
        }
        return { result: 'deleted', response: reply(200, { name: current.name }) };
      });
    }
    if (body.description === undefined && body.grants === undefined) throw new HttpError(400, 'bad_request', 'description or grants required');
    const next = checked(current);
    const group = written({ name: current.name, ...next });
    return audited(identity, 'group-update', current.name, async () => {
      try {
        if (group.description !== current.description) await svc.updateGroup(group.name, group.description);
        await store.putGroup({ ...group, updatedBy: identity.email });
      } finally {
        groupGrants.changed();
      }
      return { result: plural(group.grants.length, 'grant'), response: reply(200, { group }) };
    });
  }

  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

  // A managed candidate's workload, by its name (the id is not for people), with the router the dashboard links to.
  // A Google Cloud candidate has no region to find its router by (a `global` load balancer): its workload is the row, among the
  // fleet's, of its project whose backend service is the candidate's by name and scope (the scope discovery gives a row: the load
  // balancer's region for a regional or internal one, else the row's; global otherwise), on whichever router it is.
  type FleetRows = () => Promise<WorkloadSummary[]>;
  const rowsOf = (): FleetRows => {
    let rows: Promise<WorkloadSummary[]> | undefined;
    return () => (rows ??= fleet ? fleet.listWorkloads().catch((err: Error) => {
      console.warn(JSON.stringify({ level: 'warn', event: 'FleetNotListed', error: err.message }));
      return [] as WorkloadSummary[];
    }) : Promise.resolve([]));
  };
  const serviceScope = (row: WorkloadSummary) => googleScopeOf(row.lb, row.region);
  const googleKey = (c: Candidate) => {
    const m = /^projects\/[^/]+\/(global|regions\/[^/]+)\/backendServices\/([^/]+)$/.exec(c.backendService ?? c.id);
    return m ? `${m[1]}#${m[2]}` : null;
  };
  async function googleRow(c: Candidate, rows: FleetRows): Promise<WorkloadSummary | null> {
    const key = googleKey(c);
    if (!key) return null;
    return (await rows()).find((w) => w.account === c.account && typeof w.backendService === 'string' && `${serviceScope(w)}#${w.backendService.split('/').at(-1)}` === key) ?? null;
  }
  // The other way, a workload's candidate (its idle share): AWS's is its target group, by its ARN; a Google Cloud one's is its
  // backend service, by the path its row's name gives in the scope of its load balancer (the candidate's id).
  function candidateIdOf(w: Record<string, unknown>, account: string, region: string): string | null {
    // A standalone workload's candidate is its resource.
    if (w.kind === 'standalone') return typeof w.resourceArn === 'string' ? w.resourceArn : typeof w.resource === 'string' ? w.resource : null;
    if (cloudOf(account) !== 'gcp') return typeof w.targetGroupArn === 'string' ? w.targetGroupArn : null;
    return typeof w.backendService === 'string' ? googleServicePath(account, 'backendServices', w.backendService, w.lb as WorkloadSummary['lb'], region) : null;
  }
  // When candidates' idle shares were read (discovery idle-share.ts): the time a share holds when the last scan of its region
  // did not read it (a kept share; none when it is undated), else its region's last scan, from its account's scan state, read
  // once an account and only then (one by one: the API's role has no BatchGetItem). A state that can't be read gives no
  // time, never an error.
  function idleDates(store: DiscoveryStore) {
    const scans = new Map<string, Promise<AccountScan | null>>();
    const scanOf = (account: string) => scans.get(account) ?? scans.set(account, (async () => store.getAccountScan(account))().catch(() => null)).get(account)!;
    return async (c: Pick<AnyCandidate, 'account' | 'region' | 'idleHours7d' | 'idleReadAt' | 'idleUndated' | 'goneAt'>): Promise<{ idleReadAt?: string }> => {
      const dated = typeof c.idleHours7d === 'number' && !c.idleReadAt && !c.idleUndated && !c.goneAt;
      const idleReadAt = idleReadAtOf(c, dated ? await scanOf(c.account) : null);
      return idleReadAt ? { idleReadAt } : {};
    };
  }
  // A workload's idle share from its candidate (its bar's), with the time it was read.
  const idleOf = async (c: AnyCandidate | null, readAt: ReturnType<typeof idleDates>) =>
    (c && typeof c.idleHours7d === 'number' ? { idleHours7d: c.idleHours7d, requests7d: c.requests7d, ...(await readAt(c)) } : {});

  async function withWorkload(c: AnyCandidate, rows: FleetRows = rowsOf()) {
    if (!c.workloadId) return c;
    if (cloudOf(c.account) === 'gcp' && !isStandalone(c)) {
      const row = await googleRow(c, rows);
      if (!row) return c;
      // The row names its router as the router calls itself (dmtr-<region>); the manager's name for it is by its project and
      // region (dmtr-<project>-<region>, routers.ts).
      const router = routers.find((r) => r.cloud === 'gcp' && r.account === row.account && r.region === row.region);
      return { ...c, workload: { router: router?.name ?? row.router, workloadId: c.workloadId, name: (row.name as string | undefined) ?? c.workloadId } };
    }
    // A Google Cloud standalone one: its row by its resource, on the router that holds it (another region's, or the one named;
    // final review I5).
    if (cloudOf(c.account) === 'gcp') {
      const row = (await rows()).find((w) => w.account === c.account && (w as { resource?: unknown }).resource === c.id);
      if (!row) return c;
      const router = routers.find((r) => r.cloud === 'gcp' && r.account === row.account && r.region === row.region);
      return { ...c, workload: { router: router?.name ?? row.router, workloadId: (row.workloadId as string | undefined) ?? c.workloadId, name: (row.name as string | undefined) ?? c.workloadId } };
    }
    const router = routers.find((r) => accountOfRouter(r) === c.account && r.region === c.region);
    const summary = fleet ? await fleet.getWorkload(c.account, c.region, c.workloadId).catch(() => null) : null;
    if (!router && !summary) return c;
    return { ...c, workload: { router: router?.name ?? summary!.router, workloadId: c.workloadId, name: (summary?.name as string | undefined) ?? c.workloadId } };
  }

  // --- The Google Cloud connection: the CLI's record (dormeto gcp connect), whose routers are registered at once ---------

  // Viewers read it under /api and /iam; only an IAM caller (dormeto gcp connect and disconnect) writes it, so that no
  // dashboard session unregisters the fleet's Google Cloud routers by mistake.
  async function googleRoute(method: string, identity: Identity, event: ApiEvent, g: GoogleApi): Promise<ApiResponse | null> {
    if (method === 'GET') return reply(200, { connection: await g.get() });
    if (method !== 'PUT' && method !== 'DELETE') return null;
    need(identity, 'admin');
    if (identity.via !== 'iam') throw new HttpError(403, 'forbidden', 'the Google Cloud connection is written by dormeto gcp connect and removed by dormeto gcp disconnect (through /iam): the dashboard only reads it');
    const before = await g.get();
    const registered = await g.routers.list();
    if (method === 'PUT') {
      const connection = googleRecord(bodyOf(event), managerAccount);
      return audited(identity, 'google-connection', connection.project, async () => {
        await g.put(connection);
        // The record is the connection's truth: the routers it no longer names are unregistered (the AWS ones are never touched).
        for (const r of before?.routers ?? []) {
          if (!connection.routers.some((k) => k.project === r.project && k.region === r.region)) await g.routers.delete(r.project, r.region);
        }
        for (const r of connection.routers) {
          // What the record gives (the controller and version connect read) is registered; what it leaves empty keeps
          // what was learnt since: the controller and version discovery read, or the version the watchdog's probe read from
          // the router's health.
          const known = registered.find((i) => i.cloud === 'gcp' && i.account === r.project && i.region === r.region);
          await g.routers.put({
            name: `dmtr-${r.region}`, account: r.project, region: r.region, controller: '', onboarder: '', version: '', build: '',
            installedBy: 'cli', cloud: 'gcp', installedAt: connection.connectedAt,
            ...known, ...(r.controller ? { controller: r.controller } : {}), ...(r.version ? { version: r.version } : {}),
          });
        }
        // Each router registered gets the organization's settings, and where to report (router push design §4.1): those
        // with a controller known, as a settings write does. None while settings.json was never written (a router refuses
        // manager-settings without its ETag): the first settings write pushes them. A read that fails leaves the connection
        // written: a later settings write, or connect again, pushes them.
        const current = await globalSettings?.current?.().catch((err: Error) => {
          console.warn(JSON.stringify({ level: 'warn', event: 'ManagerSettingsNotPushed', error: `settings.json: ${err.message}` }));
          return null;
        });
        if (current) {
          await refreshRouters();
          await pushSettings(current.doc, current.etag, (x) => connection.routers.some((k) => k.project === x.account && k.region === x.region));
        }
        return { result: `${plural(connection.routers.length, 'router')}, ${plural(connection.scopes.length, 'scope')}`, response: reply(200, { connection }) };
      });
    }
    return audited(identity, 'google-connection', before?.project ?? 'google', async () => {
      // Every Google Cloud registration, those discovery added too; the AWS ones stay.
      const gone = registered.filter((i) => i.cloud === 'gcp');
      for (const i of gone) await g.routers.delete(i.account, i.region);
      await g.delete();
      return { result: `disconnected, ${plural(gone.length, 'router')} unregistered`, response: reply(200, { connection: null }) };
    });
  }

  async function discoveryRoute(method: string, sub: string | undefined, identity: Identity, event: ApiEvent, d: DiscoveryApi): Promise<ApiResponse | null> {
    // The last run and the counts per status (scale design §5); the candidates come by page.
    if (method === 'GET' && !sub) {
      await settleExpired(d);
      // The last run that ran (or runs); a Run now refused since (another run was in progress) is given apart, so that it
      // never hides that run and its result.
      const [newest, lastRun, counts] = await Promise.all([d.store.lastRun(), d.store.lastRun({ completed: true }), d.store.getCounts()]);
      const refused = newest?.status === 'skipped' && (!lastRun || newest.startedAt > lastRun.startedAt) ? newest : null;
      // Each target says the cloud of its account (an AWS account or a project).
      const withClouds = (run: RunRecord | null) => (run ? { ...run, targets: run.targets.map((t) => ({ ...t, ...cloudField(t.account) })) } : run);
      return reply(200, { lastRun: withClouds(lastRun), ...(refused ? { refused: withClouds(refused) } : {}), counts: counts?.counts ?? lastRun?.counts ?? {}, ...(accessRoles ? { access: { ...accessRoles, source: 'terraform' } } : {}) });
    }
    // Organization access of the last run (packaging design §3): the counts, and the accounts not ready by page.
    if (method === 'GET' && sub === 'access') {
      const q = event.queryStringParameters ?? {};
      const limit = q.limit === undefined ? ACCESS_PAGE : Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > ACCESS_MAX) throw new HttpError(400, 'bad_request', `limit must be 1 to ${ACCESS_MAX}`);
      const report = await d.store.accessReport({ limit, ...(q.cursor ? { cursor: q.cursor } : {}) });
      // Every account it names, the forwarders' included (R5c review I6).
      const forwarders = report.forwarders && {
        ...report.forwarders,
        impossible: report.forwarders.impossible.filter((f) => sees(identity, f.account, '')),
        failed: (report.forwarders.failed ?? []).filter((f) => sees(identity, f.account, '')),
      };
      return reply(200, {
        ...report, accounts: report.accounts.filter((a) => sees(identity, a.account, '')).map((a) => ({ ...a, ...cloudField(a.account) })), ...(forwarders ? { forwarders } : {}),
        ...(report.discoveryOnly ? { discoveryOnly: report.discoveryOnly.filter((account) => sees(identity, account, '')) } : {}),
      });
    }
    if (method === 'GET' && sub === 'candidates') {
      const q = event.queryStringParameters ?? {};
      const status = q.status as Status;
      if (!CANDIDATE_STATUSES.includes(status)) throw new HttpError(400, 'bad_request', `status must be one of ${CANDIDATE_STATUSES.join(', ')}`);
      const cloud = q.account ? cloudOf(q.account) : null;
      if ((q.account && !cloud) || (q.region && (!cloud || !isCandidateRegion(cloud, q.region)))) {
        throw new HttpError(400, 'bad_request', 'account must be 12 digits or a project ID, with a region of its cloud; a region needs its account');
      }
      const limit = q.limit === undefined ? CANDIDATES_PAGE : Number(q.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new HttpError(400, 'bad_request', 'limit must be a positive integer');
      // One kind, on the page read (as the caller's scope: a page may hold fewer, its cursor goes on).
      if (q.kind !== undefined && q.kind !== 'http' && q.kind !== 'standalone') throw new HttpError(400, 'bad_request', 'kind must be http or standalone');
      let page;
      try {
        page = await d.store.pageCandidates({ status, limit: Math.min(limit, CANDIDATES_MAX), ...(q.cursor ? { cursor: q.cursor } : {}), ...(q.account ? { account: q.account } : {}), ...(q.region ? { region: q.region } : {}) });
      } catch (err) {
        if (err instanceof InvalidCursor) throw new HttpError(400, 'bad_request', 'invalid cursor');
        throw err;
      }
      const shown = page.candidates.filter((c) => visible(identity, { account: c.account, region: c.region }) && (!q.kind || (q.kind === 'standalone') === isStandalone(c)));
      // The onboarding or offboarding running on a candidate (the dashboard shows it in progress).
      const running = shown.length ? ((await operations?.list()) ?? []).filter((op) => op.status === 'running' && (op.type === 'onboard' || op.type === 'offboard')) : [];
      const operationOf = (c: AnyCandidate) => {
        // A Google Cloud onboarding names the backend service's path (its router's region is not the candidate's).
        if (cloudOf(c.account) === 'gcp') {
          const op = running.find((o) => o.target.account === c.account
            && (o.type === 'onboard' ? o.target.backendService === (c.backendService ?? c.id) : Boolean(c.workloadId) && o.target.workloadId === c.workloadId));
          return op ? { operation: { id: op.id, type: op.type } } : {};
        }
        const op = running.find((o) => o.target.account === c.account && o.target.region === c.region
          // A standalone candidate's onboarding targets its resource.
          && (o.type === 'onboard' ? (isStandalone(c) ? o.target.resourceArn === c.resourceArn : o.target.targetGroupArn === c.targetGroupArn) : Boolean(c.workloadId) && o.target.workloadId === c.workloadId));
        return op ? { operation: { id: op.id, type: op.type } } : {};
      };
      const rows = rowsOf();
      const readAt = idleDates(d.store);
      return reply(200, { candidates: await Promise.all(shown.map(async (c) => ({ ...(await withWorkload(c, rows)), ...(await readAt(c)), ...cloudField(c.account), ...operationOf(c) }))), cursor: page.cursor });
    }
    if (method === 'POST' && sub === 'run') {
      need(identity, 'operator');
      return audited(identity, 'discovery-run', 'discovery', async () => {
        await d.run(identity.email);
        return { result: 'requested', response: reply(202, { accepted: true }) };
      });
    }
    if (sub === 'config') {
      const inventory = (await d.store.getInventory()) ?? { accounts: [], ous: {} };
      // The lint counts the active manual exclusions, as runs do.
      const exclusions = await d.store.listExclusions();
      const linted = (config: DiscoveryConfig) => lint(withExclusions(config, exclusions, now()), inventory);
      if (method === 'GET') {
        const stored = await d.store.getConfig();
        const config = stored?.config ?? defaultConfig(discoveryMode);
        return reply(200, { config, updatedAt: stored?.updatedAt ?? null, updatedBy: stored?.updatedBy ?? null, lint: linted(config) });
      }
      if (method === 'PUT') {
        need(identity, 'admin');
        const { config, errors } = validateConfig(bodyOf(event));
        if (!config) return reply(400, { error: 'bad_request', message: 'invalid configuration', errors });
        // Event-driven refresh creates roles and rules in the member accounts: audited with its accounts.
        const refresh = config.eventRefresh ? `, event-driven refresh ${config.eventRefresh.enabled ? `on for ${config.eventRefresh.accounts?.join(' ') ?? 'every ready account'}` : 'off'}` : '';
        const summary = `${plural(config.filters.length, 'filter')}, ${plural(config.globalExcludes.length, 'global exclude')}, regions ${config.regions.join(' ')}${refresh}`;
        return audited(identity, 'discovery-config', 'discovery', async () => {
          await d.store.putConfig(config, identity.email);
          return { result: summary, response: reply(200, { config, lint: linted(config) }) };
        });
      }
    }
    if (method === 'POST' && (sub === 'dismiss' || sub === 'restore')) {
      need(identity, 'operator');
      const body = bodyOf(event);
      const ids = body.ids;
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || ids.some((id) => typeof id !== 'string')) {
        throw new HttpError(400, 'bad_request', 'ids must be a list of 1 to 100 candidate IDs');
      }
      const note = typeof body.note === 'string' ? body.note.slice(0, 256) : undefined;
      const found = await Promise.all((ids as string[]).map((id) => d.store.getCandidate(id)));
      const missing = (ids as string[]).filter((_, i) => !found[i] || !sees(identity, found[i]!.account, found[i]!.region));
      if (missing.length) throw new HttpError(404, 'not_found', `unknown candidates: ${missing.join(', ')}`);
      const at = new Date(now()).toISOString();
      return audited(identity, `discovery-${sub}`, (ids as string[]).join(' '), async () => {
        const updated = (found as Candidate[]).map((c) => {
          const { dismissed: _, ...rest } = c;
          return restatus(sub === 'dismiss' ? { ...rest, dismissed: { by: identity.email, at, ...(note ? { note } : {}) } } : rest, at);
        });
        await d.store.replaceCandidates(updated, found as Candidate[]);
        return { result: plural(updated.length, 'candidate'), response: reply(200, { candidates: updated.map((c) => ({ ...c, ...cloudField(c.account) })) }) };
      });
    }
    return null;
  }

  // --- Manual exclusions: global excludes with a reason, author and expiry; the managed workloads they match are paused --

  function exclusionTarget(body: Record<string, unknown>, inventoryName: (account: string) => string): Exclusion['target'] {
    const target = body.target as Record<string, unknown> | undefined;
    const kind = target?.kind as ExclusionKind;
    if (!target || !EXCLUSION_KINDS.includes(kind)) throw new HttpError(400, 'bad_request', `target.kind must be ${EXCLUSION_KINDS.join(', ')}`);
    if (kind === 'account') {
      const account = String(target.account ?? '');
      if (!isAccount(account) && !isProject(account)) throw new HttpError(400, 'bad_request', 'target.account must be a 12-digit account ID or a project ID');
      return { kind, account, name: inventoryName(account) };
    }
    // A Google Cloud standalone resource by its path (plan 5).
    if (kind === 'resource' && target.path !== undefined) {
      const path = String(target.path);
      if (!GOOGLE_RESOURCE_PATH.test(path)) throw new HttpError(400, 'bad_request', 'target.path must be the path of a Compute Engine VM (projects/<project>/zones/<zone>/instances/<name>), a managed instance group (projects/<project>/zones|regions/<location>/instanceGroupManagers/<name>) or a Cloud SQL instance (projects/<project>/instances/<name>)');
      const parts = path.split('/');
      const location = parts.length === 6 ? parts[3]! : '';
      return { kind, path, account: parts[1]!, ...(location ? { region: /-[a-z]$/.test(location) ? location.replace(/-[a-z]$/, '') : location } : {}), name: parts.at(-1)! };
    }
    if (kind === 'resource') {
      const arn = String(target.arn ?? '');
      const m = RESOURCE_ARN.exec(arn);
      if (!m) throw new HttpError(400, 'bad_request', RESOURCE_TEXT);
      const [region, account, name] = [1, 4, 7, 10].map((i) => m.slice(i, i + 3)).find((g) => g[0])!;
      return { kind, arn, account: account!, region: region!, name: name! };
    }
    // Google Cloud names a backend service (a target group) or a URL map (a load balancer) by its path.
    if (target.path !== undefined) {
      const path = String(target.path);
      const parsed = googlePath(path);
      if (!parsed || parsed.kind !== (kind === 'target-group' ? 'backendServices' : 'urlMaps')) {
        throw new HttpError(400, 'bad_request', `target.arn must be the ARN of an application ${KIND_TEXT[kind]}, or target.path the path of a Google Cloud ${kind === 'target-group' ? 'backend service' : 'URL map'}`);
      }
      return { kind, path, account: parsed.project, region: parsed.region, name: parsed.name };
    }
    const arn = String(target.arn ?? '');
    const parsed = ARNS[kind].exec(arn);
    if (!parsed) throw new HttpError(400, 'bad_request', `target.arn must be the ARN of an application ${KIND_TEXT[kind]}, or target.path the path of a Google Cloud ${kind === 'target-group' ? 'backend service' : 'URL map'}`);
    return { kind, arn, account: parsed[2]!, region: parsed[1]!, name: parsed[3]! };
  }

  const targetText = (t: Exclusion['target']) => `${KIND_TEXT[t.kind]} ${t.name}${t.kind === 'account' && t.name !== t.account ? ` (${t.account})` : ''}`;

  // The stored candidates decided again with the current exclusions.
  // The stored candidates decided again with the exclusions (no run needed): those of the given accounts only (an
  // exclusion concerns one account), or all.
  async function rescoped(d: DiscoveryApi, accounts?: string[]) {
    const load = accounts ? Promise.all(accounts.map((a) => d.store.accountCandidates(a))).then((x) => x.flat()) : d.store.listCandidates();
    const [stored, exclusions, inventory, candidates] = await Promise.all([d.store.getConfig(), d.store.listExclusions(), d.store.getInventory(), load]);
    const changed = rescope(candidates, withExclusions(stored?.config ?? defaultConfig(discoveryMode), exclusions, now()), inventory ?? { accounts: [], ous: {} }, now());
    await d.store.replaceCandidates(changed, candidates);
    return changed.length;
  }

  // An expired exclusion no longer applies: the stored candidates are re-scoped once (no run needed), on the next read.
  async function settleExpired(d: DiscoveryApi): Promise<Exclusion[]> {
    const exclusions = await d.store.listExclusions();
    const lapsed = exclusions.filter((e) => e.expiresAt && Date.parse(e.expiresAt) <= now() && !e.lapsedAt);
    if (!lapsed.length) return exclusions;
    // Claimed first, by one caller each (the Discovery view reads /discovery and /exclusions at once): only the caller
    // that marks it lapsed re-scopes, so the counts move once.
    const at = new Date(now()).toISOString();
    const claimed: Exclusion[] = [];
    for (const e of lapsed) {
      let mine = false;
      await d.store.updateExclusion(e.id, (x) => {
        mine = !x.lapsedAt;
        return mine ? { ...x, lapsedAt: at } : x;
      });
      if (mine) claimed.push(e);
    }
    if (claimed.length) await rescoped(d, [...new Set(claimed.map((e) => e.target.account))]);
    return d.store.listExclusions();
  }



  async function exclusionsRoute(method: string, id: string | undefined, identity: Identity, event: ApiEvent, d: DiscoveryApi): Promise<ApiResponse | null> {
    if (method === 'GET' && !id) {
      const all = (await settleExpired(d)).filter((e) => sees(identity, e.target.account, e.target.region));
      const active = new Set(activeExclusions(all, now()).map((e) => e.id));
      // The workloads each one paused, by their names (from their summaries; the id is not for people), with the cloud of
      // their account when the entry names one.
      const named = async (p: NonNullable<Exclusion['paused']>[number]) => {
        const summary = fleet && p.account && p.region ? await fleet.getWorkload(p.account, p.region, p.workloadId).catch(() => null) : null;
        return { ...p, ...cloudField(p.account), ...(summary?.name ? { name: summary.name } : {}) };
      };
      return reply(200, {
        exclusions: await Promise.all(all.map(async (e) => ({
          ...e, target: { ...e.target, ...cloudField(e.target.account) }, ...(e.paused ? { paused: await Promise.all(e.paused.map(named)) } : {}), expired: !e.liftedAt && !active.has(e.id), lifting: Boolean(e.liftedAt),
        }))),
      });
    }
    if (method === 'POST' && !id) {
      need(identity, 'operator');
      const body = bodyOf(event);
      const inventory = await d.store.getInventory();
      const target = exclusionTarget(body, (account) => inventory?.accounts.find((a) => a.id === account)?.name ?? account);
      if (!sees(identity, target.account, target.region)) throw new HttpError(404, 'not_found', `unknown target: ${targetText(target)}`);
      const reason = reasonIn(body, REASON_MAX - EXCLUDED.length);
      const expiresAt = aheadIn(body, 'expiresAt', now());
      const workload = body.workload as { router?: string; id?: string } | undefined;
      let hint: { id: string } | undefined;
      if (workload !== undefined) {
        const router = routers.find((r) => r.name === workload?.router);
        if (!router || !ID.test(String(workload?.id ?? '')) || target.kind !== 'target-group'
          || (router.account ?? managerAccount) !== target.account || (!target.path && router.region !== target.region)) {
          throw new HttpError(400, 'bad_request', 'workload must name a registered router of the target group\'s account (project) and region (any region of a Google Cloud project\'s) and a workload id, with a target group exclusion');
        }
        // A standalone workload has no target group to exclude (the router's refusal, said before any change).
        const row = fleet ? await fleet.getWorkload(router.account ?? managerAccount ?? '', router.region, String(workload.id)).catch(() => null) : null;
        if (row?.kind === 'standalone') throw new HttpError(409, 'conflict', `workload ${workload.id} is a standalone workload: it has no ${router.cloud === 'gcp' ? 'backend service' : 'target group'} to exclude`);
        hint = { id: String(workload.id) };
      }
      const exclusion: Exclusion = { id: newId(), target, reason, by: identity.email, at: new Date(now()).toISOString(), ...(expiresAt ? { expiresAt } : {}) };
      if (!operations) throw new HttpError(503, 'unavailable', 'the operations workflow is not configured');
      return audited(identity, 'exclude', targetText(target), async () => {
        // Stored first: the exclusion stands even if a router cannot be reached. The workflow pauses its workloads
        // (scale design §6): the API answers at once, whatever their number.
        await d.store.putExclusion(exclusion);
        // The workflow pauses it in the routers of the target group's account and region (it knows installed routers by
        // another name). Without its operation nothing would pause its workloads: the exclusion is not kept, the caller
        // tries again (an operation that throws never started).
        let op: Operation;
        let candidates: number;
        try {
          candidates = await rescoped(d, [target.account]);
          op = await operations.create('exclude', { exclusionId: exclusion.id, ...(hint ? { hint: { workloadId: hint.id } } : {}) }, identity.email);
        } catch (err) {
          await d.store.deleteExclusion(exclusion.id);
          await rescoped(d, [target.account]).catch(() => 0);
          throw new HttpError(503, 'unavailable', `the operation pausing its workloads could not start (${(err as Error).message}): nothing excluded, try again`);
        }
        const result = [reason, ...(expiresAt ? [`until ${expiresAt}`] : []), `operation ${op.id}`].join('; ');
        return { result, response: reply(202, { exclusion: { ...exclusion, target: { ...exclusion.target, ...cloudField(exclusion.target.account) } }, candidates, operation: operationView(op) }) };
      });
    }
    if (method === 'DELETE' && id) {
      need(identity, 'operator');
      const exclusion = await d.store.getExclusion(decodeURIComponent(id));
      if (!exclusion || !sees(identity, exclusion.target.account, exclusion.target.region)) throw new HttpError(404, 'not_found', `unknown exclusion: ${id}`);
      if (!operations) throw new HttpError(503, 'unavailable', 'the operations workflow is not configured');
      return audited(identity, 'exclusion-lift', targetText(exclusion.target), async () => {
        // The operation first: one runs per exclusion at a time, and a lift refused meanwhile changes nothing. Then marked
        // lifted (it no longer applies; the operation marks it too); the operation resumes its workloads and deletes it
        // once all are resumed: until then it stays listed, and Lift again retries.
        let op: Operation;
        try {
          op = await operations.create('lift-exclusion', { exclusionId: exclusion.id }, identity.email);
        } catch (err) {
          const conflict = conflictOf(err);
          if (conflict) return conflict;
          throw err;
        }
        const at = new Date(now()).toISOString();
        await d.store.updateExclusion(exclusion.id, (x) => ({ ...x, liftedAt: x.liftedAt ?? at }));
        const candidates = await rescoped(d, [exclusion.target.account]);
        return { result: `${exclusion.reason}; operation ${op.id}`, response: reply(202, { candidates, operation: operationView(op) }) };
      });
    }
    return null;
  }

  // --- Operations: onboard, offboard, install, upgrade and uninstall routers -------------------------------------------

  const ADMIN_TYPES = new Set(['install-router', 'upgrade-router', 'uninstall-router']);
  // The manager's updates are the administrators' (the Update page's), whatever the perimeter.
  const seesOperation = (identity: Identity, op: Operation) => (op.type === 'update-manager' ? RANK[identity.role] >= RANK.admin : sees(identity, op.target.account, op.target.region));
  // The workload an offboarding or an onboarding (once its preview named the workload) concerns.
  const workloadOf = (op: Operation) => {
    const id = op.type === 'offboard' ? op.target.workloadId : op.type === 'onboard' ? op.context.workloadId : undefined;
    return typeof id === 'string' ? { account: op.target.account, region: op.target.region, id } : null;
  };
  // An operation as answered: its target says the cloud of its account beside it (a stored record has none).
  const operationView = (op: Operation) => (op.target?.account ? { ...op, target: { ...op.target, ...cloudField(op.target.account) } } : op);
  // What a member is shown of an operation: who and what, its steps and their errors; not its input, context or holds.
  const memberView = (op: Operation) => {
    const w = workloadOf(op);
    const router = op.type === 'offboard' ? op.target.router : routers.find((r) => accountOfRouter(r) === op.target.account && r.region === op.target.region)?.name;
    return {
      id: op.id, type: op.type, status: op.status, target: { ...(router ? { router } : {}), ...(w ? { workloadId: w.id } : {}) }, by: op.by, createdAt: op.createdAt, updatedAt: op.updatedAt,
      steps: op.steps.map((st) => ({ name: st.name, status: st.status, ...(st.status === 'failed' && st.detail ? { error: st.detail } : {}) })),
    };
  };
  // A member reads the operations on the workloads they read; the others are the built-in roles'.
  const readsOperation = (identity: Identity, index: Map<string, Record<string, string>>, op: Operation) => {
    if (RANK[identity.role] >= RANK.viewer) return seesOperation(identity, op);
    const w = workloadOf(op);
    return w !== null && seesOperation(identity, op) && readsIn(identity, index, w.account, w.region, w.id);
  };
  async function operationsRoute(method: string, id: string | undefined, identity: Identity, event: ApiEvent, ops: OperationsApi): Promise<ApiResponse | null> {
    if (method === 'GET' && !id) {
      const index = RANK[identity.role] >= RANK.viewer ? new Map<string, Record<string, string>>() : await tagIndex(identity);
      const shown = (await ops.list()).filter((op) => readsOperation(identity, index, op));
      // The running manager updates follow their requests (the install build does not write the records); as they are when
      // that fails (the next read tries again).
      const operations = update ? await update.refreshOperations(shown).catch((err: Error) => {
        console.error(JSON.stringify({ level: 'error', event: 'UpdateOperationsNotRefreshed', error: err.message }));
        return shown;
      }) : shown;
      return reply(200, { operations: RANK[identity.role] >= RANK.viewer ? operations.map(operationView) : operations.map(memberView) });
    }
    if (method === 'GET' && id) {
      const op = await ops.get(decodeURIComponent(id));
      const index = op && RANK[identity.role] < RANK.viewer ? await tagIndex(identity) : new Map<string, Record<string, string>>();
      if (!op || !readsOperation(identity, index, op)) throw new HttpError(404, 'not_found', `unknown operation: ${id}`);
      return reply(200, RANK[identity.role] >= RANK.viewer ? operationView(op) : memberView(op));
    }
    if (method !== 'POST' || id) return null;
    const body = bodyOf(event);
    const type = String(body.type ?? '') as WorkflowType;
    if (!['onboard', 'offboard', ...ADMIN_TYPES].includes(type)) throw new HttpError(400, 'bad_request', 'type must be onboard, offboard, install-router, upgrade-router or uninstall-router');
    need(identity, ADMIN_TYPES.has(type) ? 'admin' : 'operator');
    let input: Record<string, unknown>;
    let target: string;
    let forced = false;
    if (type === 'onboard') {
      const name = nameOf(body.name, { required: false });
      const candidateId = String(body.candidateId ?? '');
      const c = await discovery?.store.getCandidate(candidateId);
      // A Google Cloud resource the last scan did not list: plan 5's safety net, in words that say what to do.
      // The caller's scope first (final review, minor 7): its project and the region its path names (a Cloud SQL path names none).
      if (!c && GOOGLE_RESOURCE_PATH.test(candidateId) && isProject(candidateId.split('/')[1] ?? '')) {
        const location = /\/(?:zones|regions)\/([^/]+)\//.exec(candidateId)?.[1];
        if (!sees(identity, candidateId.split('/')[1], location?.replace(/-[a-z]$/, ''))) throw new HttpError(400, 'bad_request', `unknown candidate: ${candidateId}`);
        throw new HttpError(400, 'bad_request', notListed(candidateId, (await discovery?.store.getConfig())?.config.standalone === 'on'));
      }
      if (!c || !sees(identity, c.account, c.region)) throw new HttpError(400, 'bad_request', `unknown candidate: ${candidateId}`);
      // A Google Cloud standalone candidate the last scan found ineligible or onboarded, or no longer pending in scope (the router
      // cannot see a backend service; final review I3).
      const googleStandalone = isStandalone(c) && cloudOf(c.account) === 'gcp';
      if (googleStandalone) {
        const refusal = standaloneOnboardRefusal(c);
        if (refusal) throw new HttpError(409, 'conflict', refusal);
      }
      await needCommandRole(c.account);
      if (body.settings !== undefined && (typeof body.settings !== 'object' || body.settings === null || Array.isArray(body.settings))) throw new HttpError(400, 'bad_request', 'settings must be an object');
      if (body.databases !== undefined && !Array.isArray(body.databases)) throw new HttpError(400, 'bad_request', 'databases must be a list');
      const onGoogle = isProject(c.account);
      // A standalone candidate's settings by its kind (the waker's keys refused in the router's words); its idle keys are the
      // router's preview's to check.
      kindSettingsFailures(body.settings as Record<string, unknown> | undefined, isStandalone(c) ? 'standalone' : 'http');
      settingsOfFailures(body.settings as Record<string, unknown> | undefined, onGoogle ? 'gcp' : 'aws');
      if (onGoogle) cloudSqlFailures((body.databases ?? []) as unknown[]);
      else rdsFailures((body.databases ?? []) as unknown[]);
      // A Google Cloud router is 0.40.0 or later (checked with its choice): it takes Hibernate.
      const router = onGoogle ? (isStandalone(c) ? googleStandaloneRouterOf(c, body.router, identity) : googleRouterOf(c, body.router, identity)) : null;
      // The safety net again, now, as the discovery account: the scan may be days old (final review I3). A check that cannot be
      // made refuses.
      if (googleStandalone) {
        let problems: string[];
        try {
          if (!google?.call) throw new Error('no Google Cloud connection');
          const call = google.call.bind(google);
          problems = await standaloneBackingProblems((method, url, payload) => call('discovery', method, url, payload), c.account, c);
        } catch (err) {
          throw new HttpError(409, 'conflict', `cannot onboard ${c.id}: the manager could not check that no load balancer uses it (${(err as Error).message}): try again`);
        }
        if (problems.length) throw new HttpError(409, 'conflict', `cannot onboard ${c.id}: ${problems.join('; ')}`);
      }
      // A router before 0.32.0 would refuse the setting at the preview ("unknown setting hibernate"): refused here, with the
      // upgrade it needs. Without a router there, the onboarding installs the manager's own.
      if (!onGoogle && (body.settings as Record<string, unknown> | undefined)?.hibernate !== undefined) {
        const router = routers.find((r) => accountOfRouter(r) === c.account && r.region === c.region);
        const running = router ? await versionOfRouter(router) : null;
        if (router && running && !atLeastCore(running, '0.32.0')) throw new HttpError(409, 'conflict', `router ${router.name} is older than 0.32.0: upgrade it to onboard with Hibernate`);
      }
      if (body.tags !== undefined) {
        const problem = tagsProblem(body.tags);
        if (problem) throw new HttpError(400, 'bad_request', problem);
        if (Object.keys(body.tags as object).length > 0 && RANK[identity.role] < RANK.admin) {
          await refuse(identity, 'onboard', name ? `${candidateId} as ${name}` : candidateId, 'admin role required to set tags at onboarding');
        }
      }
      // On Google Cloud, the router chosen (its name and region) and the project's number, which the tag bindings name.
      const onRouter = router ? { router: router.name, region: router.region, projectNumber: await projectNumberOf(c.account) } : {};
      input = { candidateId, ...onRouter, ...(name ? { name } : {}), settings: body.settings ?? {}, databases: body.databases ?? [], ...(body.tags !== undefined ? { tags: body.tags } : {}) };
      target = name ? `${candidateId} as ${name}` : candidateId;
    } else if (type === 'install-router') {
      const account = String(body.account ?? '');
      const region = String(body.region ?? '');
      // A Google Cloud router's install, upgrade and uninstall change IAM policies: the CLI's (Google Cloud manager design §8).
      if (isProject(account)) throw new HttpError(400, 'bad_request', `a Google Cloud router is installed with the CLI: ${installCommand(account, isRegion('gcp', region) ? region : '<region>', routerVersion)}`);
      if (!isAccount(account) || !isRegion('aws', region)) throw new HttpError(400, 'bad_request', 'account (12 digits) and region required');
      if (!sees(identity, account, region)) throw new HttpError(404, 'not_found', `unknown account or region: ${account}/${region}`);
      await needCommandRole(account);
      input = { account, region };
      target = `${account}/${region}`;
    } else {
      const router = routerOf(String(body.router ?? ''), identity);
      const account = router.account ?? managerAccount ?? '';
      if (type === 'offboard') {
        const workloadId = String(body.workloadId ?? '');
        if (!ID.test(workloadId)) throw new HttpError(400, 'bad_request', `invalid workload id: ${workloadId}`);
        // On Google Cloud, the project's number, which the tag bindings the offboarding removes name (Google Cloud manager
        // design §8). What only the CLI undoes (GKE access, request logs) the operation refuses before anything changes.
        const onProject = router.cloud === 'gcp' ? { projectNumber: await projectNumberOf(account) } : {};
        // Forced (`force: true`, Google Cloud's REST name): a workload that is down is not woken, and its backends stay down.
        // An AWS router known to be older would answer "wake it first": refused here, with the upgrade it needs; one whose
        // version is not known goes on, and the operation's offboard step says it. Google Cloud's routers all take it.
        if (body.force !== undefined && typeof body.force !== 'boolean') throw new HttpError(400, 'bad_request', 'force: must be true or false');
        forced = body.force === true;
        if (forced && router.cloud !== 'gcp' && below(await versionOfRouter(router) ?? '', FORCE_AND_FALLBACKS_ROUTER)) {
          throw new HttpError(409, 'conflict', `router ${router.name} is older than ${FORCE_AND_FALLBACKS_ROUTER}: upgrade it to offboard with force`);
        }
        input = { router: router.name, account, region: router.region, workloadId, ...onProject, ...(forced ? { force: true } : {}) };
        target = `${router.name}/${workloadId}`;
      } else {
        // A Google Cloud router's uninstall changes IAM policies: the CLI's.
        if (router.cloud === 'gcp' && type !== 'upgrade-router') {
          throw new HttpError(400, 'bad_request', `a Google Cloud router is uninstalled with the CLI: dormeto gcp routers uninstall --project ${account} --region ${router.region}`);
        }
        // Its upgrade is the router's own, when the verdict the views show allows it (router upgrade design 2026-12-06 §6.2):
        // read from the router now unless the manager's release decides alone; else refused with the verdict's sentence.
        const to = router.cloud === 'gcp' ? await googleUpgradeTarget(router) : null;
        input = { account, region: router.region, ...(to ? { version: to } : {}) };
        target = router.name;
      }
    }
    return audited(identity, `operation-${type}`, target, async () => {
      try {
        const op = await ops.create(type, input, identity.email);
        return { result: `started ${op.id}${forced ? ', forced' : ''}`, response: reply(202, { operation: operationView(op) }) };
      } catch (err) {
        const conflict = conflictOf(err);
        if (conflict) return conflict;
        throw err;
      }
    });
  }

  // The version a Google Cloud router is upgraded to by the manager, or the 409 that says why it is not (the verdict's
  // sentence, the command in it). The router is asked now, whatever the views keep; one that cannot answer fails the request.
  async function googleUpgradeTarget(router: Router): Promise<string> {
    const refuse = (verdict: GoogleUpgradeVerdict & { possible: false }, version: string | null | undefined) => new HttpError(409, 'conflict', verdict.text ?? `router ${router.name} is up to date: it runs ${version}`);
    const alone = upgradeVerdict(router, null, null);
    if (!alone.possible && alone.reason === 'no-release') throw refuse(alone, null);
    if (routerTooOld(router.installed?.version ?? '')) {
      const old = upgradeVerdict(router, router.installed?.version, null);
      if (!old.possible) throw refuse(old, router.installed?.version);
    }
    const { answer, version } = await askUpgrade(router);
    const verdict = upgradeVerdict(router, version ?? router.installed?.version, answer);
    if (!verdict.possible) throw refuse(verdict, version ?? router.installed?.version);
    return verdict.to;
  }

  // The version a router runs: its last report (or the manager's install or upgrade since), else its own answer; null when
  // neither tells.
  async function versionOfRouter(router: Router): Promise<string | null> {
    const summary = fleet ? (await fleet.listRouters().catch(() => [] as RouterSummary[])).find((x) => x.account === accountOfRouter(router) && x.region === router.region) : undefined;
    if (summary && reporting(summary, now())) return (router.installed && Date.parse(router.installed.at) > Date.parse(summary.checkedAt) ? router.installed : summary).version;
    const answer = await invoke(router, { action: 'router' }).catch(() => null) as { router?: { version?: unknown } } | null;
    return typeof answer?.router?.version === 'string' ? answer.router.version : null;
  }

  // A Google Cloud standalone resource's router (plan 5): the one the body names among the project's; else the router of the
  // resource's region; else the project's only one (a router serves its whole project). Too old for standalone workloads: the CLI
  // upgrades it.
  function googleStandaloneRouterOf(c: AnyCandidate, asked: unknown, identity: Identity): Router {
    const ofProject = routers.filter((r) => r.cloud === 'gcp' && r.account === c.account && sees(identity, r.account, r.region));
    const names = ofProject.map((r) => r.name).join(', ');
    let router: Router | undefined;
    if (asked !== undefined) {
      router = ofProject.find((r) => r.name === asked);
      if (!router) throw new HttpError(400, 'bad_request', `router: ${JSON.stringify(asked)} is not a router of project ${c.account}${names ? ` (${names})` : ''}`);
    } else router = ofProject.find((r) => r.region === c.region) ?? (ofProject.length === 1 ? ofProject[0] : undefined);
    if (!router && ofProject.length > 1) throw new HttpError(400, 'bad_request', `project ${c.account} has ${ofProject.length} routers and none in ${c.region}: name the one to onboard on in router (${names})`);
    if (!router) throw new HttpError(400, 'bad_request', `no router in project ${c.account}: ${installCommand(c.account, c.region === 'global' ? '<region>' : c.region, routerVersion)}`);
    const version = router.installed?.version ?? '';
    if (routerTooOld(version)) throw new HttpError(409, 'router_too_old', tooOldText(version, c.account, router.region, routerVersion));
    return router;
  }

  // A Google Cloud candidate's router (Google Cloud manager design §8): a regional load balancer's is the router of its
  // region; a global one's the project's router, the one the body names when the project has several. None there: the CLI
  // installs one; one before 0.40.0 has no /v1/actions.
  function googleRouterOf(c: Candidate, asked: unknown, identity: Identity): Router {
    const ofProject = routers.filter((r) => r.cloud === 'gcp' && r.account === c.account && sees(identity, r.account, r.region));
    const names = ofProject.map((r) => r.name).join(', ');
    let router: Router | undefined;
    if (asked !== undefined) {
      router = ofProject.find((r) => r.name === asked);
      if (!router) throw new HttpError(400, 'bad_request', `router: ${JSON.stringify(asked)} is not a router of project ${c.account}${names ? ` (${names})` : ''}`);
      if (c.region !== 'global' && router.region !== c.region) throw new HttpError(400, 'bad_request', `router: a regional load balancer is onboarded on the router of its region, ${c.region}`);
    } else if (c.region !== 'global') {
      router = ofProject.find((r) => r.region === c.region);
    } else if (ofProject.length > 1) {
      throw new HttpError(400, 'bad_request', `project ${c.account} has ${ofProject.length} routers: name the one to onboard on in router (${names})`);
    } else {
      router = ofProject[0];
    }
    const where = c.region === 'global' ? `project ${c.account}` : `project ${c.account}, region ${c.region}`;
    if (!router) throw new HttpError(400, 'bad_request', `no router in ${where}: ${installCommand(c.account, c.region === 'global' ? '<region>' : c.region, routerVersion)}`);
    const version = router.installed?.version ?? '';
    if (routerTooOld(version)) throw new HttpError(409, 'router_too_old', tooOldText(version, c.account, router.region, routerVersion));
    return router;
  }

  // A project's number (Resource Manager's `name: projects/<number>`), read as the discovery account: a Google Cloud
  // onboarding's tag bindings name the project by it. What Google refuses is a 502 with Google's words.
  async function projectNumberOf(project: string): Promise<string> {
    const unread = (why: string) => new HttpError(502, 'google_error', `project ${project}: its number can't be read as the discovery account (${why})`);
    let answer: { name?: unknown };
    try {
      if (!google?.call) throw new Error('no Google Cloud connection');
      answer = await google.call<{ name?: unknown }>('discovery', 'GET', `https://cloudresourcemanager.googleapis.com/v3/projects/${project}`);
    } catch (err) {
      if (!(err instanceof GoogleError)) throw unread((err as Error).message);
      throw unread(`Google: ${[err.host, err.status, err.reason].filter((part) => part !== '').join(' ')}: ${err.message}`);
    }
    const number = typeof answer?.name === 'string' ? /^projects\/(\d{1,20})$/.exec(answer.name)?.[1] : undefined;
    if (!number) throw unread(`Resource Manager answered the name ${JSON.stringify(answer?.name ?? null)}`);
    return number;
  }

  // Refused before an operation starts where the last discovery run found the account's command role missing (packaging
  // design §3); an account never checked is let through (its operation fails as before).
  async function needCommandRole(account: string) {
    const command = (await discovery?.store.getAccountScan(account).catch(() => null))?.access?.command;
    // A project's reason is the access check's words: what is missing where, and the connect command.
    if (command && !command.ok && isProject(account)) throw new HttpError(409, 'no_access', `project ${account}: ${command.reason}; see the Organization access page`);
    if (command && !command.ok && command.discoveryOnly) {
      throw new HttpError(409, 'no_access', `account ${account} is set up for discovery only (its access has no command role): onboarding and router installs are not possible there`);
    }
    if (command && !command.ok) {
      throw new HttpError(409, 'no_access', `account ${account}: its command role ${accessRoles?.commandRole ?? 'DmtCommandRole'} cannot be assumed (${command.reason}); see the Organization access page`);
    }
  }

  // Another operation holds the same target: 409, with its id.
  function conflictOf(err: unknown): { result: string; response: ApiResponse } | null {
    if ((err as Error).name !== 'Conflict') return null;
    const operationId = (err as { operationId?: string }).operationId;
    return { result: `conflict: ${operationId}`, response: reply(409, { error: 'conflict', message: (err as Error).message, operationId }) };
  }

  // --- The Google Cloud routers' credentials (router credentials design 2026-11-15 §2, §3) ------------------------------------

  // Not a user's route: the token proves a router, never a person; no role, no MFA, no audit. A token that is not a registered
  // router's is refused before STS is asked; no body is read. The answer holds credentials: it is never logged, and a failure
  // is logged with STS's message alone.
  async function routerCredentials(event: ApiEvent, r: NonNullable<ApiOptions['routerReports']>): Promise<ApiResponse> {
    const token = routerOfToken(event.requestContext.authorizer?.jwt?.claims);
    const unknown = (why: string) => new HttpError(403, 'router_unknown', why);
    if (!token) throw unknown('the token is not a Google Cloud router\'s (dmtr-<region>@<project>.iam.gserviceaccount.com, verified)');
    const { project, region } = token;
    if (!google || !(await google.get())) throw unknown('the manager has no Google Cloud connection: dormeto gcp connect');
    if (!(await google.routers.list()).some((i) => i.cloud === 'gcp' && i.account === project && i.region === region)) {
      throw unknown(`router ${project}/${region} is not registered with this manager: dormeto gcp connect, or the next discovery run`);
    }
    const source = googleSourceOf(project, region);
    let session: AssumedCredentials | undefined;
    try {
      session = await r.assume({ RoleArn: r.roleArn, RoleSessionName: sessionNameOf(project, region), DurationSeconds: SESSION_SECONDS, Policy: sessionPolicyOf(r.bus.arn, source) });
    } catch (err) {
      console.warn(JSON.stringify({ level: 'warn', event: 'RouterCredentialsNotIssued', project, region, error: (err as Error).message }));
      throw new HttpError(502, 'no_credentials', 'the manager could not issue credentials: try again later');
    }
    const expiration = session?.Expiration ? new Date(session.Expiration) : null;
    if (!session?.AccessKeyId || !session.SecretAccessKey || !session.SessionToken || !expiration || Number.isNaN(expiration.getTime())) {
      console.warn(JSON.stringify({ level: 'warn', event: 'RouterCredentialsNotIssued', project, region, error: 'STS answered no credentials' }));
      throw new HttpError(502, 'no_credentials', 'the manager could not issue credentials: try again later');
    }
    return reply(200, {
      credentials: { accessKeyId: session.AccessKeyId, secretAccessKey: session.SecretAccessKey, sessionToken: session.SessionToken, expiration: expiration.toISOString() },
      bus: { name: r.bus.name, region: r.bus.region },
      source,
      managerSettings: { etag: (await globalSettings?.etag?.()) ?? null },
    });
  }

  return async function handler(event: ApiEvent): Promise<ApiResponse> {
    const method = event.requestContext.http.method;
    // The prefix decides where the identity comes from, and neither path falls back to the other's.
    const viaIam = /^\/iam(\/|$)/.test(event.rawPath);
    const parts = event.rawPath.replace(viaIam ? /^\/iam\/?/ : /^\/api\/?/, '').split('/').filter(Boolean);
    try {
      // The credentials route, apart from the dashboard's and the CLI's: before any user's identity is read.
      if (event.routeKey === CREDENTIALS_ROUTE || event.rawPath === CREDENTIALS_PATH) {
        if (method !== 'POST' || !routerReports) throw new HttpError(404, 'not_found', 'not found');
        return await routerCredentials(event, routerReports);
      }
      if (method === 'GET' && parts.length === 1 && parts[0] === 'health') return reply(200, { status: 'ok', version });
      const identity = viaIam ? iamIdentityOf(event) : identityOf(event);
      if (!identity) throw new HttpError(401, 'unauthorized', 'sign in required');
      // The route's IAM policy is the gate; a caller outside the manager's account is refused here as well.
      if (identity.via === 'iam' && managerAccount && event.requestContext.authorizer?.iam?.accountId !== managerAccount) {
        throw new HttpError(401, 'unauthorized', 'IAM callers must belong to the manager\'s account');
      }
      const isMe = method === 'GET' && parts.length === 1 && parts[0] === 'me';
      if (identity.via !== 'iam') await applyMfa(identity, isMe, isMe && event.queryStringParameters?.fresh === '1');
      await refreshRouters();
      return await route(method, parts, identity, event);
    } catch (err) {
      if (err instanceof HttpError) return reply(err.statusCode, { error: err.code, message: err.message });
      if (err instanceof RouterError) {
        const [status, code] = (err.code && REFUSALS[err.code]) || (err.refusal ? [409, err.refusal] : [502, 'router_error']);
        return reply(status, { error: code, message: err.message });
      }
      console.error(JSON.stringify({ level: 'error', event: 'ApiError', error: (err as Error).message }));
      return reply(500, { error: 'internal', message: 'internal error' });
    }
  };
}
