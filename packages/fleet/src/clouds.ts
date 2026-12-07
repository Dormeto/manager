// One model for both clouds (Google Cloud design §3): `account` is the AWS account or the Google Cloud project, so
// every key keeps its shape and the cloud is read from the account, never stored. The patterns of both clouds live here.
export type Cloud = 'aws' | 'gcp';

// The router version the manager needs on Google Cloud to call it (/v1/actions): the manager's calls and
// the dashboard's Routers view both read this floor. Declared again as ROUTER_MINIMUM in @dormeto/google, whose transport
// names it when a router has no /v1/actions (it can't import this package): packages/fleet/test/router-minimum.test.ts pins
// the two equal.
export const GOOGLE_ROUTER_MINIMUM = '0.40.0';

// The router version a Google Cloud router reports from (router push design 2026-11-14 §4, §6.4): one below it is still called
// by the manager, but sends no event: the watchdog says it too old, with the command that upgrades it.
export const GOOGLE_REPORT_MINIMUM = '0.41.0';

// The first router whose `settings` action takes a workload's fallback types, on both clouds, and whose AWS onboarder offboards a
// workload that is down with `force` (one router release brings both): the API's and the operations' refusals of an older
// router name it. packages/fleet/test/standalone-router.test.ts ties it to the router's checkout.
export const FORCE_AND_FALLBACKS_ROUTER = '0.46.0';

// A known version below a floor, by major.minor.patch alone (a dev router's 0.40.0-dev.1 meets 0.40.0, 0.39.0-dev.3 doesn't;
// the registry keeps the version as the router reports it); an unknown one ('' or not a version) is called, and its answer
// says.
export function below(version: string, minimum: string): boolean {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!v) return false;
  const floor = minimum.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (Number(v[i + 1]) !== floor[i]) return Number(v[i + 1]) < floor[i]!;
  return false;
}
// A Google Cloud router too old for the manager's calls.
export const routerTooOld = (version: string): boolean => below(version, GOOGLE_ROUTER_MINIMUM);
// A Google Cloud router too old to report to the manager.
export const reportsTooOld = (version: string): boolean => below(version, GOOGLE_REPORT_MINIMUM);
// The command that installs or upgrades a Google Cloud router (the CLI's: the manager never does), as the API, the operations,
// the watchdog's probe and the dashboard name it. The version named is the pinned one, never below the floor (the calls', or
// the reports' for a router too old to report; a dev release pins the AWS router's).
export const installCommand = (project: string, region: string, pinned?: string | null, floor: string = GOOGLE_ROUTER_MINIMUM): string =>
  `dormeto gcp routers install --project ${project} --region ${region}${pinned ? ` --version ${below(pinned, floor) ? floor : pinned}` : ''}`;
// A router too old for the manager, and the command that fixes it; version: '' when it is unknown (the router answered that
// it has no /v1/actions).
export const tooOldText = (version: string, project: string, region: string, pinned: string | undefined, floor: string = GOOGLE_ROUTER_MINIMUM): string =>
  `router ${version || `older than ${floor}`} can't report to the manager: ${installCommand(project, region, pinned, floor)}`;

// --- A Google Cloud router's upgrade from the manager (router upgrade design 2026-12-06 §6) ---

// The first router with the `upgrade` action: one before it has no `upgrade` in its `router` answer.
export const GOOGLE_UPGRADE_MINIMUM = '0.45.0';

// The released image the manager upgrades a Google Cloud router to (google-router.json, written by the release): the
// router's version, the image's digest in each of Dormeto's multi-regions, and the access digest of its manifest.
export interface GooglePin {
  version: string;
  digests: { europe: string; us: string; asia: string };
  access: string;
}
// The file as read: a release's pin, or no version (no release wrote it, or what it holds is not a pin).
export type GooglePinFile = GooglePin | { version: null };
const RELEASE = /^\d+\.\d+\.\d+$/;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
// The pin of a release, read as strictly as the router reads the request; anything else is no version, so nothing but
// a release's own digests is ever sent.
export function readGooglePin(raw: unknown): GooglePinFile {
  const { version, digests, access } = (raw ?? {}) as { version?: unknown; digests?: Record<string, unknown> | null; access?: unknown };
  const digest = (key: string) => (typeof digests?.[key] === 'string' && IMAGE_DIGEST.test(digests[key]) ? digests[key] : null);
  const [europe, us, asia] = [digest('europe'), digest('us'), digest('asia')];
  if (typeof version !== 'string' || !RELEASE.test(version) || !europe || !us || !asia || typeof access !== 'string' || !access) return { version: null };
  return { version, digests: { europe, us, asia }, access };
}

// -1, 0 or 1, as the router compares (router gcp/src/upgrade.mjs): a pre-release (0.45.0-dev.1, a dev router's) comes
// before its release and after the release before it.
function compareVersions(a: string, b: string): number {
  const parts = (v: string) => {
    const [base = '', pre] = v.split('-', 2);
    return { numbers: base.split('.').map((n) => Number.parseInt(n, 10) || 0), pre: pre !== undefined };
  };
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if ((x.numbers[i] ?? 0) !== (y.numbers[i] ?? 0)) return (x.numbers[i] ?? 0) > (y.numbers[i] ?? 0) ? 1 : -1;
  if (x.pre === y.pre) return 0;
  return x.pre ? -1 : 1;
}

// What a router's `router` action answers in `upgrade` (absent on a router before the action): whether its install
// allows upgrades, whose image it runs (null before any install record), the version its install record names (absent
// when it names none), its image's access digest, its last upgrade.
export interface GoogleUpgradeAnswer {
  allowed?: boolean;
  image?: 'dormeto' | 'own' | null;
  recorded?: string;
  access?: string;
  last?: unknown;
}
// Why the manager does not upgrade a router, in this order. The last three are the router's refusal reasons, in its words.
export type GoogleUpgradeReason = 'no-release' | 'up-to-date' | 'too-old' | 'own-image' | 'upgrade-not-granted' | 'access-change';
export type GoogleUpgradeVerdict = { possible: true; to: string } | { possible: false; reason: GoogleUpgradeReason; text?: string };
// The sentence of a reason (design §6.3), ending with the command for this project, region and version; none for a router
// up to date.
export function googleUpgradeText(reason: GoogleUpgradeReason | string, project: string, region: string, version: string | null | undefined): string | undefined {
  const install = installCommand(project, region, version);
  switch (reason) {
    case 'no-release': return `A Google Cloud router is upgraded with the CLI: ${install}`;
    case 'too-old': return `Routers before ${GOOGLE_UPGRADE_MINIMUM} are upgraded with the CLI: ${install}`;
    case 'own-image': return `This router runs your own image: push router ${version} to your registry and run dormeto gcp routers install --project ${project} --region ${region} --image <your image>`;
    case 'upgrade-not-granted': return `This router's project has not allowed upgrades from the manager: ${install} --with upgrades`;
    case 'access-change': return `Router ${version} needs access this router does not have, and a CLI that installs router ${version}: ${install}`;
    default: return undefined;
  }
}
// Whether a router's answer reads its upgrade to `version` unfinished: its last upgrade failed for that version, and its
// install record names an older one (a later one is an install by the CLI since: nothing of that upgrade is left).
export function googleUpgradeUnfinished(answer: GoogleUpgradeAnswer | null | undefined, version: string): boolean {
  const last = answer?.last as { state?: unknown; version?: unknown } | null | undefined;
  const recorded: unknown = answer?.recorded;
  return typeof last === 'object' && last?.state === 'failed' && last.version === version && typeof recorded === 'string' && /^\d+\.\d+\.\d+/.test(recorded) && compareVersions(recorded, version) < 0;
}
// Whether the manager upgrades a Google Cloud router, from one verdict for the API, the dashboard and the CLI: `answer` is
// the `router` action's `upgrade`, `running` the router and the version it runs ('' when unknown: the router then says),
// `pin` the release's file, `pinned` the manager's router version. Nothing is offered that the router then refuses for
// what it is (its image, its grants, its access); an upgrade that runs is followed.
export function googleUpgrade(answer: GoogleUpgradeAnswer | null | undefined, running: { project: string; region: string; version: string }, pin: GooglePinFile, pinned: string | null | undefined): GoogleUpgradeVerdict {
  const no = (reason: GoogleUpgradeReason, version: string | null | undefined): GoogleUpgradeVerdict => {
    const text = googleUpgradeText(reason, running.project, running.region, version);
    return { possible: false, reason, ...(text ? { text } : {}) };
  };
  if (pin.version === null || pin.version !== pinned) return no('no-release', pinned);
  // At the pin's version or later: up to date, unless the router's last upgrade to that version reads failed while it
  // runs it and its install record (`recorded`) names an older version (its work gave up after the controller's swap): the
  // router takes the same request again and finishes it, so the upgrade is offered, the router's other refusals holding.
  // A record at the pin's version (the CLI installed it after the failed upgrade) leaves nothing to finish: the router
  // would refuse `not-newer`. So does an answer without `recorded`: every router with the action says it when it has one.
  const order = /^\d+\.\d+\.\d+/.test(running.version) ? compareVersions(pin.version, running.version) : 1;
  const unfinished = order === 0 && googleUpgradeUnfinished(answer, pin.version);
  if (order <= 0 && !unfinished) return no('up-to-date', pin.version);
  if (!answer) return no('too-old', pin.version);
  if (answer.image === 'own') return no('own-image', pin.version);
  if (answer.allowed !== true || answer.image !== 'dormeto') return no('upgrade-not-granted', pin.version);
  if (answer.access !== pin.access) return no('access-change', pin.version);
  return { possible: true, to: pin.version };
}

const ACCOUNT = /^\d{12}$/;
// A project ID: 6 to 30 characters, lowercase letters, digits and hyphens, starting with a letter, not ending with a hyphen.
const PROJECT = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
// Patterns rather than lists: a region launched later must not need an engine upgrade.
const REGIONS: Record<Cloud, RegExp> = {
  aws: /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/,
  gcp: /^[a-z]+-[a-z]+\d{1,2}$/,
};

export const isAccount = (s: unknown): s is string => typeof s === 'string' && ACCOUNT.test(s);
export const isProject = (s: unknown): s is string => typeof s === 'string' && PROJECT.test(s);
export const cloudOf = (account: string): Cloud | null => (isAccount(account) ? 'aws' : isProject(account) ? 'gcp' : null);
export const isRegion = (cloud: Cloud, s: unknown): s is string => typeof s === 'string' && REGIONS[cloud].test(s);
// A candidate's region: a Google Cloud global load balancer's is `global`.
export const isCandidateRegion = (cloud: Cloud, s: unknown): s is string => isRegion(cloud, s) || (cloud === 'gcp' && s === 'global');

// A Google Cloud router's source on the manager's bus (router credentials design 2026-11-15 §3, §4): its session puts this
// source alone, and the fleet function reads the router's project and region from it, never from the detail.
export const GOOGLE_SOURCE_PREFIX = 'dormeto.router.gcp/';
export const googleSourceOf = (project: string, region: string): string => `${GOOGLE_SOURCE_PREFIX}${project}/${region}`;
// The project and region of such a source, null unless it is exactly the prefix, a project ID and a Google Cloud region.
export function googleSourceParts(source: unknown): { project: string; region: string } | null {
  if (typeof source !== 'string' || !source.startsWith(GOOGLE_SOURCE_PREFIX)) return null;
  const parts = source.slice(GOOGLE_SOURCE_PREFIX.length).split('/');
  return parts.length === 2 && isProject(parts[0]) && isRegion('gcp', parts[1]) ? { project: parts[0], region: parts[1] } : null;
}

// The minutes of a five-field schedule that runs every N minutes (`*/N * * * *`, a Google Cloud router's Scheduler job).
export function fiveFieldMinutes(cron: string | null | undefined): number | null {
  const m = /^\*\/(\d+) \* \* \* \*$/.exec(cron ?? '');
  return m && Number(m[1]) > 0 ? Number(m[1]) : null;
}

// A Google Cloud path of a backend service or a URL map, as the manager names them: `projects/<project>/global/<kind>/<name>`
// or `projects/<project>/regions/<region>/<kind>/<name>`. One reader for the API, discovery and the operations.
const GOOGLE_NAME = /^[a-z]([-a-z0-9]{0,61}[a-z0-9])?$/;
export interface GooglePath {
  project: string;
  region: string; // `global` or the region
  kind: 'backendServices' | 'urlMaps';
  name: string;
}
export function googlePath(s: unknown): GooglePath | null {
  if (typeof s !== 'string') return null;
  const parts = s.split('/');
  if (parts[0] !== 'projects') return null;
  const [, project, scope, ...rest] = parts;
  let region: string;
  let tail: string[];
  if (scope === 'global') {
    region = 'global';
    tail = rest;
  } else if (scope === 'regions' && isRegion('gcp', rest[0])) {
    region = rest[0]!;
    tail = rest.slice(1);
  } else return null;
  const [kind, name] = tail;
  if (tail.length !== 2 || !isProject(project) || (kind !== 'backendServices' && kind !== 'urlMaps') || !GOOGLE_NAME.test(name!)) return null;
  return { project, region, kind, name: name! };
}

// The scope of a Google Cloud workload's backend services and URL map, from its row's load balancer: a regional or internal
// one's in its region (else the router's), the others' (global, classic, cross-region internal, or none) global.
export const googleScopeOf = (lb: { kind?: string; region?: string } | undefined, region: string): string => (lb?.kind === 'regional' || lb?.kind === 'internal' ? `regions/${lb.region ?? region}` : 'global');
// The path of a backend service or a URL map a row names by name (a path is kept as it is), in the scope of its load balancer.
export const googleServicePath = (project: string, collection: 'backendServices' | 'urlMaps', value: string, lb: { kind?: string; region?: string } | undefined, region: string): string => (
  value.startsWith('projects/') ? value : `projects/${project}/${googleScopeOf(lb, region)}/${collection}/${value}`);
