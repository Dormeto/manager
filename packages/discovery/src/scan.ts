// One account and region: every rule of the application load balancers, with what Dormeto could do with it (managed,
// eligible, ineligible and why), its host names and tags, and how idle its target group was over the last 7 days.
// Ported from the router discovery (router lambda/src/lib/candidates.mjs).
import { errorText } from './error-text.js';
import { idleUnread, keptShare } from './idle-share.js';
import type { BackendKind, DiscoveredRule, IdleShare, RuleRef, ScannedRule } from './types.js';
import { refused, standaloneRules, type StandaloneReport } from './standalone.js';
import { standaloneIdle } from './standalone-idle.js';
import { EKS_ACTIONS, clustersOf, kubernetesBackend, type Cluster, type KubernetesBackend, type KubernetesPorts } from './kubernetes.js';

const WORKLOAD_TAG = 'dormeto:workload';
const ROLE_TAG = 'dormeto:role';
const SHADOWS_TAG = 'dormeto:shadows'; // a Dormeto rule before a customer rule (R4c)
const HOUR_MS = 3_600_000;
const IDLE_WINDOW_HOURS = 168;

export type Tag = { Key?: string; Value?: string };
type Condition = { Field?: string; Values?: string[]; HostHeaderConfig?: { Values?: string[] }; PathPatternConfig?: { Values?: string[] } };
type Action = { Type?: string; Order?: number; TargetGroupArn?: string; ForwardConfig?: { TargetGroups?: { TargetGroupArn?: string; Weight?: number }[] } };
export type Rule = { RuleArn?: string; Priority?: string; IsDefault?: boolean; Conditions?: Condition[]; Actions?: Action[] };
type LoadBalancer = { LoadBalancerArn?: string; LoadBalancerName?: string; Type?: string };
type Listener = { ListenerArn?: string; Port?: number; Protocol?: string };
export type TargetGroup = { TargetGroupArn?: string; TargetGroupName?: string; TargetType?: string; LoadBalancerArns?: string[]; VpcId?: string };
type MetricQuery = {
  Id: string;
  ReturnData: boolean;
  MetricStat: { Metric: { Namespace: string; MetricName: string; Dimensions: { Name: string; Value: string }[] }; Period: number; Stat: string };
};

export type AutoScalingGroup = { AutoScalingGroupName?: string; AutoScalingGroupARN?: string; TargetGroupARNs?: string[]; Tags?: Tag[] };
export type Instance = { InstanceId?: string; State?: { Name?: string }; RootDeviceType?: string; InstanceLifecycle?: string; Tags?: Tag[] };
export type Service = {
  serviceArn?: string; serviceName?: string; status?: string; schedulingStrategy?: string; loadBalancers?: { targetGroupArn?: string }[];
  tags?: { key?: string; value?: string }[];
};
export type DbInstance = { DBInstanceIdentifier?: string; DBInstanceArn?: string; DBClusterIdentifier?: string; ReadReplicaSourceDBInstanceIdentifier?: string; TagList?: Tag[] };
export type DbCluster = { DBClusterIdentifier?: string; DBClusterArn?: string; EngineMode?: string; TagList?: Tag[] };

// Read-only calls of the discovery role (DmtDiscoveryRole), as plain functions: AWS SDK clients or fakes.
export interface ScanPorts {
  elbv2: {
    describeLoadBalancers(input: { Marker?: string }): Promise<{ LoadBalancers?: LoadBalancer[]; NextMarker?: string }>;
    describeListeners(input: { LoadBalancerArn: string; Marker?: string }): Promise<{ Listeners?: Listener[]; NextMarker?: string }>;
    describeRules(input: { ListenerArn: string; Marker?: string }): Promise<{ Rules?: Rule[]; NextMarker?: string }>;
    describeTags(input: { ResourceArns: string[] }): Promise<{ TagDescriptions?: { ResourceArn?: string; Tags?: Tag[] }[] }>;
    describeTargetGroups(input: { Marker?: string; TargetGroupArns?: string[] }): Promise<{ TargetGroups?: TargetGroup[]; NextMarker?: string }>;
    describeTargetHealth(input: { TargetGroupArn: string }): Promise<{ TargetHealthDescriptions?: { Target?: { Id?: string } }[] }>;
  };
  autoscaling?: {
    describeAutoScalingGroups(input: { NextToken?: string }): Promise<{ AutoScalingGroups?: AutoScalingGroup[]; NextToken?: string }>;
  };
  // The instances behind an instance target group, read only where the region has EKS clusters (their nodes); every
  // instance of the region, a page at a time, for the standalone scan.
  ec2?: {
    describeInstances(input: { InstanceIds?: string[]; NextToken?: string }): Promise<{ Reservations?: { Instances?: Instance[] }[]; NextToken?: string }>;
  };
  ecs?: {
    listClusters(input: { nextToken?: string }): Promise<{ clusterArns?: string[]; nextToken?: string }>;
    listServices(input: { cluster: string; nextToken?: string }): Promise<{ serviceArns?: string[]; nextToken?: string }>;
    // include: ['TAGS'] for the standalone scan only.
    describeServices(input: { cluster: string; services: string[]; include?: 'TAGS'[] }): Promise<{ services?: Service[] }>;
  };
  // The standalone scan's databases (vision standalone workloads design §6).
  rds?: {
    describeDBInstances(input: { Marker?: string }): Promise<{ DBInstances?: DbInstance[]; Marker?: string }>;
    describeDBClusters(input: { Marker?: string }): Promise<{ DBClusters?: DbCluster[]; Marker?: string }>;
  };
  cloudwatch?: {
    getMetricData(input: { StartTime: Date; EndTime: Date; MetricDataQueries: MetricQuery[]; NextToken?: string; ScanBy?: 'TimestampAscending' | 'TimestampDescending' }): Promise<{ MetricDataResults?: { Id?: string; Timestamps?: Date[]; Values?: number[]; StatusCode?: string; Messages?: { Code?: string; Value?: string }[] }[]; NextToken?: string }>;
  };
  // The region's EKS clusters and their API (Kubernetes workloads, R10.5).
  kubernetes?: KubernetesPorts;
}

// The IAM actions of these calls and of the enabled regions: the discovery role's policy grants them, nothing more
// (infra/terraform/modules/access/discovery-policy.json; a test keeps them in line).
export const DISCOVERY_ACTIONS = [
  'ec2:DescribeRegions',
  'elasticloadbalancing:DescribeLoadBalancers', 'elasticloadbalancing:DescribeListeners', 'elasticloadbalancing:DescribeRules',
  'elasticloadbalancing:DescribeTags', 'elasticloadbalancing:DescribeTargetGroups', 'elasticloadbalancing:DescribeTargetHealth',
  'autoscaling:DescribeAutoScalingGroups',
  // A cluster's nodes behind an instance target group (R10.5): never offered as instances to nap.
  'ec2:DescribeInstances',
  'ecs:ListClusters', 'ecs:ListServices', 'ecs:DescribeServices',
  'cloudwatch:GetMetricData',
  // Event refresh: whether a trail logs the management writes of the region (aws.ts trailCovers).
  'cloudtrail:DescribeTrails', 'cloudtrail:GetTrailStatus', 'cloudtrail:GetEventSelectors',
  // Its own role's tags: an account set up for discovery only (aws.ts discoveryOnlyOf).
  'iam:GetRole',
  // Kubernetes workloads (R10.5): the region's clusters; their API answers through the role's access entry.
  ...EKS_ACTIONS,
  // The standalone scan's databases (vision standalone workloads design §6): their describe answers carry their tags
  // (TagList); rds:ListTagsForResource is granted with them.
  'rds:DescribeDBInstances', 'rds:DescribeDBClusters', 'rds:ListTagsForResource',
];

// Pages of an AWS list call: ELBv2 (Marker/NextMarker), Auto Scaling (NextToken), ECS (nextToken).
export async function all<T>(call: (token: Record<string, string>) => Promise<Record<string, unknown>>, key: string, token = { in: 'Marker', out: 'NextMarker' }): Promise<T[]> {
  const items: T[] = [];
  let next: string | undefined;
  do {
    const page = await call(next ? { [token.in]: next } : {});
    items.push(...((page[key] as T[] | undefined) ?? []));
    next = page[token.out] as string | undefined;
  } while (next);
  return items;
}

const chunks = <T>(list: T[], size: number): T[][] => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

async function tagsOf(elbv2: ScanPorts['elbv2'], arns: string[]): Promise<Map<string, Record<string, string>>> {
  const tags = new Map<string, Record<string, string>>();
  for (const batch of chunks([...new Set(arns)], 20)) {
    const { TagDescriptions = [] } = await elbv2.describeTags({ ResourceArns: batch });
    for (const d of TagDescriptions) {
      if (d.ResourceArn) tags.set(d.ResourceArn, Object.fromEntries((d.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? ''])));
    }
  }
  return tags;
}

// Target group → Auto Scaling group name and ECS service ARN (the backends that register targets in it).
// The EKS cluster a node (instance or Auto Scaling group) belongs to, from the tags EKS, node groups and Karpenter put.
export function nodeClusterOf(tags: Tag[] = []): string | null {
  for (const { Key = '', Value = '' } of tags) {
    if (['eks:cluster-name', 'eks:eks-cluster-name', 'aws:eks:cluster-name'].includes(Key) && Value) return Value;
    if (Key.startsWith('kubernetes.io/cluster/')) return Key.slice('kubernetes.io/cluster/'.length);
  }
  return null;
}

// asgs and described: every group and service as read (the standalone scan's).
// problems: what the standalone scan says the run could not read (the services' tags).
type Owners = { groups: Map<string, { name: string; arn?: string; cluster?: string }>; services: Map<string, string>; asgs: AutoScalingGroup[]; described: Service[]; problems: string[] };
export const ECS_TAGS_UNREAD = 'resource tags of ECS services could not be read: the discovery role may not describe them with their tags; they are listed without them';

// standalone: the services are described with their tags.
async function backendOwners({ autoscaling, ecs }: ScanPorts, { standalone = false } = {}): Promise<Owners> {
  const groups = new Map<string, { name: string; arn?: string; cluster?: string }>();
  const services = new Map<string, string>();
  let asgs: AutoScalingGroup[] = [];
  const everyService: Service[] = [];
  const problems: string[] = [];
  // With their tags while that is allowed: a refusal describes them without (and the run says so), never fails the region.
  let tagged = standalone;
  const describe = async (cluster: string, batch: string[]) => {
    if (tagged) {
      try {
        return await ecs!.describeServices({ cluster, services: batch, include: ['TAGS'] });
      } catch (err) {
        if (!refused(err)) throw err;
        tagged = false;
        problems.push(ECS_TAGS_UNREAD);
      }
    }
    return ecs!.describeServices({ cluster, services: batch });
  };
  if (autoscaling) {
    asgs = await all<AutoScalingGroup>((i) => autoscaling.describeAutoScalingGroups(i), 'AutoScalingGroups', { in: 'NextToken', out: 'NextToken' });
    for (const g of asgs) {
      const cluster = nodeClusterOf(g.Tags);
      for (const arn of g.TargetGroupARNs ?? []) groups.set(arn, { name: g.AutoScalingGroupName ?? '', ...(g.AutoScalingGroupARN ? { arn: g.AutoScalingGroupARN } : {}), ...(cluster ? { cluster } : {}) });
    }
  }
  if (ecs) {
    const clusters = await all<string>((i) => ecs.listClusters(i), 'clusterArns', { in: 'nextToken', out: 'nextToken' });
    for (const cluster of clusters) {
      const arns = await all<string>((i) => ecs.listServices({ ...i, cluster }), 'serviceArns', { in: 'nextToken', out: 'nextToken' });
      for (const batch of chunks(arns, 10)) {
        const { services: described = [] } = await describe(cluster, batch);
        everyService.push(...described);
        for (const s of described) for (const lb of s.loadBalancers ?? []) if (lb.targetGroupArn && s.serviceArn) services.set(lb.targetGroupArn, s.serviceArn);
      }
    }
  }
  return { groups, services, asgs, described: everyService, problems };
}

interface Forward {
  type: string | undefined;
  groups: string[]; // weight > 0
  all: string[];
}

// Target groups that receive traffic from the rule (weight > 0), and the type of its final action.
function forwardOf(rule: Rule): Forward {
  const action = [...(rule.Actions ?? [])].sort((a, b) => (a.Order ?? 0) - (b.Order ?? 0)).at(-1) ?? {};
  if (action.Type !== 'forward') return { type: action.Type, groups: [], all: [] };
  const groups = action.ForwardConfig?.TargetGroups ?? [{ TargetGroupArn: action.TargetGroupArn, Weight: 1 }];
  return {
    type: 'forward',
    groups: groups.filter((g) => (g.Weight ?? 1) > 0).map((g) => g.TargetGroupArn ?? ''),
    all: groups.map((g) => g.TargetGroupArn ?? ''),
  };
}

const hostsOf = (rule: Rule): string[] =>
  (rule.Conditions ?? []).filter((c) => c.Field === 'host-header').flatMap((c) => c.HostHeaderConfig?.Values ?? c.Values ?? []);

// A rule's conditions, whatever their order and their values' order: equal for two rules matching the same requests.
const conditionsKey = (rule: Rule): string => (rule.Conditions ?? []).map((c) => {
  const values = c.HostHeaderConfig?.Values ?? c.PathPatternConfig?.Values ?? c.Values;
  return `${c.Field}=${values ? [...values].sort().join('|') : JSON.stringify(c)}`;
}).sort().join('&');

function conditionsOf(rule: Rule): string {
  if (rule.IsDefault) return 'default';
  const parts = (rule.Conditions ?? []).map((c) => {
    if (c.Field === 'host-header') return `host ${(c.HostHeaderConfig?.Values ?? c.Values ?? []).join(' | ')}`;
    if (c.Field === 'path-pattern') return `path ${(c.PathPatternConfig?.Values ?? c.Values ?? []).join(' | ')}`;
    return c.Field ?? '';
  });
  return parts.join(', ') || 'any';
}

const REASONS: Record<string, string> = {
  redirect: 'redirect action',
  'fixed-response': 'fixed response',
  'authenticate-oidc': 'authentication only',
  'authenticate-cognito': 'authentication only',
};

export const lbDimension = (arn: string) => arn.split(':loadbalancer/')[1] ?? arn;
export const tgDimension = (arn: string) => arn.split(':').at(-1) ?? arn;

// Hourly request sums of the last 7 days per target group: idle hours = hours without data or with 0 requests. A batch
// CloudWatch fails for (a throttling, a refusal) is given to `failed` and left out.
async function idleHours(cloudwatch: NonNullable<ScanPorts['cloudwatch']>, pairs: { lb: string; tg: string }[], now: () => number, failed: (targetGroups: string[], err: unknown) => void) {
  const end = Math.floor(now() / HOUR_MS) * HOUR_MS;
  const start = end - IDLE_WINDOW_HOURS * HOUR_MS;
  const out = new Map<string, { idleHours7d: number; requests7d: number }>();
  for (const batch of chunks(pairs, 500)) {
    let MetricDataResults: { Id?: string; Values?: number[] }[];
    try {
      ({ MetricDataResults = [] } = await cloudwatch.getMetricData({
        StartTime: new Date(start),
        EndTime: new Date(end),
        MetricDataQueries: batch.map((p, i) => ({
          Id: `q${i}`,
          ReturnData: true,
          MetricStat: {
            Metric: {
              Namespace: 'AWS/ApplicationELB',
              MetricName: 'RequestCount',
              Dimensions: [{ Name: 'LoadBalancer', Value: lbDimension(p.lb) }, { Name: 'TargetGroup', Value: tgDimension(p.tg) }],
            },
            Period: 3600,
            Stat: 'Sum',
          },
        })),
      }));
    } catch (err) {
      failed(batch.map((p) => p.tg), err);
      continue;
    }
    for (const result of MetricDataResults) {
      const pair = batch[Number((result.Id ?? '').slice(1))];
      if (!pair) continue;
      const values = result.Values ?? [];
      out.set(pair.tg, {
        idleHours7d: IDLE_WINDOW_HOURS - values.filter((v) => v > 0).length,
        requests7d: Math.round(values.reduce((sum, v) => sum + v, 0)),
      });
    }
  }
  return out;
}

// A rule of a candidate, as listed on the dashboard.
const ruleRef = (row: Row): RuleRef => ({
  id: row.rule.RuleArn ?? '',
  listener: `${row.listener.Protocol}:${row.listener.Port}`,
  priority: row.rule.Priority ?? '',
  conditions: conditionsOf(row.rule),
  hosts: hostsOf(row.rule),
  managed: Boolean(row.managed),
});

const MAX_RULES = 10;
const rank = (priority: string | undefined) => (priority === undefined || priority === 'default' ? Infinity : Number(priority));

interface Row {
  lb: LoadBalancer;
  listener: Listener;
  rule: Rule;
  forward: Forward;
  managed?: string; // workload of a rule tagged dormeto:workload
  shadowedBy?: string; // workload whose shadow rule (dormeto:shadows) covers this customer rule
  app?: TargetGroup; // the one application target group it forwards to
}

type ScanOptions = {
  now?: () => number; onClusters?: (clusters: Cluster[]) => void; storedIdle?: () => Promise<Map<string, IdleShare>>; log?: { warn(event: string, data?: object): void };
  onProblems?: (problems: string[]) => void; standalone?: boolean; onStandalone?: (report: StandaloneReport) => void;
};

// onClusters: the region's clusters as read (the estimate lists those it cannot read). storedIdle: the idle share stored for
// each candidate, by id, read only when CloudWatch fails. onProblems: told the idle shares of HTTP candidates CloudWatch failed
// for, one text an error (the run says them on the region). standalone (the perimeter's standalone scan on): the standalone
// candidates too, after the HTTP ones, and onStandalone told what the scan could not read; off, not one call more.
export async function scanRegion(ports: ScanPorts, where: { account: string; region: string }, options?: ScanOptions & { standalone?: false }): Promise<ScannedRule[]>;
export async function scanRegion(ports: ScanPorts, where: { account: string; region: string }, options?: ScanOptions): Promise<DiscoveredRule[]>;
export async function scanRegion(ports: ScanPorts, where: { account: string; region: string }, { now = Date.now, onClusters, storedIdle, log, onProblems, standalone = false, onStandalone }: ScanOptions = {}): Promise<DiscoveredRule[]> {
  const { elbv2 } = ports;
  const lbs = (await all<LoadBalancer>((i) => elbv2.describeLoadBalancers(i), 'LoadBalancers')).filter((lb) => lb.Type === 'application');
  const rows: Row[] = [];
  for (const lb of lbs) {
    const listeners = await all<Listener>((i) => elbv2.describeListeners({ ...i, LoadBalancerArn: lb.LoadBalancerArn ?? '' }), 'Listeners');
    for (const listener of listeners.sort((a, b) => (a.Port ?? 0) - (b.Port ?? 0))) {
      const rules = await all<Rule>((i) => elbv2.describeRules({ ...i, ListenerArn: listener.ListenerArn ?? '' }), 'Rules');
      for (const rule of rules) rows.push({ lb, listener, rule, forward: forwardOf(rule) });
    }
  }
  const groups = new Map((await all<TargetGroup>((i) => elbv2.describeTargetGroups(i), 'TargetGroups')).map((g) => [g.TargetGroupArn ?? '', g]));
  const tags = await tagsOf(elbv2, [
    ...lbs.map((lb) => lb.LoadBalancerArn ?? ''),
    ...rows.map((r) => r.rule.RuleArn ?? ''),
    ...rows.flatMap((r) => r.forward.all),
  ].filter(Boolean));
  const visible = rows.filter((r) => tags.get(r.rule.RuleArn ?? '')?.[ROLE_TAG] !== 'admin');
  const owners = await backendOwners(ports, { standalone });
  // A discovery role without EKS rights (accounts set up before 0.10.0) scans the region as before.
  const clusters = ports.kubernetes ? await clustersOf(ports.kubernetes, where).catch((err) => {
    if (/AccessDenied|not authorized/i.test(`${(err as Error).name} ${(err as Error).message}`)) return [];
    throw err;
  }) : [];
  onClusters?.(clusters);

  // The application target group of each rule: the one it forwards to, or, managed, its target group that is not the waker.
  // Managed: a rule tagged dormeto:workload, or one forwarding to a waker target group (tagged so by onboarding): the
  // controller makes the rule of Dormeto's Ingress, or patches a lone Ingress's, and never tags them (spec section 6).
  const wakerOf = (row: Row) => row.forward.all.map((arn) => groups.get(arn)).filter((g) => g?.TargetType === 'lambda')
    .map((g) => tags.get(g!.TargetGroupArn ?? '')?.[WORKLOAD_TAG]).find(Boolean);
  for (const row of visible) {
    row.managed = tags.get(row.rule.RuleArn ?? '')?.[WORKLOAD_TAG] ?? wakerOf(row);
    if (row.forward.type !== 'forward') continue;
    if (row.managed) row.app = row.forward.all.map((arn) => groups.get(arn)).find((g) => g && g.TargetType !== 'lambda');
    else if (row.forward.groups.length === 1) {
      const g = groups.get(row.forward.groups[0]!);
      if (g && g.TargetType !== 'lambda' && g.TargetType !== 'alb') row.app = g;
    }
  }
  // Customer rules covered by a workload's shadow (R4c): left untouched, they are part of the workload.
  for (const row of visible) {
    const covered = row.managed ? tags.get(row.rule.RuleArn ?? '')?.[SHADOWS_TAG] : undefined;
    const customer = covered ? visible.find((r) => r.rule.RuleArn === covered) : undefined;
    if (customer) customer.shadowedBy = row.managed;
  }
  // Dormeto's Ingress in a group forwards to its own target group, before the customer rule whose conditions it copies:
  // that rule is the workload's, and its target group (the one onboarded) the workload's application target group.
  for (const row of visible) {
    if (!row.managed || !row.app || tags.get(row.rule.RuleArn ?? '')?.[WORKLOAD_TAG]) continue;
    const customer = visible.find((r) => !r.managed && r.app && r.listener.ListenerArn === row.listener.ListenerArn
      && rank(r.rule.Priority) > rank(row.rule.Priority) && conditionsKey(r.rule) === conditionsKey(row.rule));
    if (!customer) continue;
    customer.shadowedBy = row.managed;
    row.app = customer.app;
  }
  // Target groups receiving traffic from a weighted forward of several target groups (canary, blue-green).
  const weighted = new Set(visible.filter((r) => !r.managed && r.forward.type === 'forward' && r.forward.groups.length > 1).flatMap((r) => r.forward.groups));
  const byGroup = new Map<string, Row[]>();
  for (const row of visible) if (row.app?.TargetGroupArn) byGroup.set(row.app.TargetGroupArn, [...(byGroup.get(row.app.TargetGroupArn) ?? []), row]);

  const candidates: ScannedRule[] = [];
  for (const [arn, members] of byGroup) {
    candidates.push(await groupCandidate(arn, members.sort((a, b) => rank(a.rule.Priority) - rank(b.rule.Priority)), { where, tags, weighted, elbv2, ec2: ports.ec2, owners, clusters }));
  }
  for (const row of visible.filter((r) => !r.app)) candidates.push(ruleCandidate(row, where, tags, groups));

  const measured = candidates.filter((c) => c.eligibility !== 'ineligible' && c.targetGroupArn);
  const pairs = [...new Map(measured.map((c) => [c.targetGroupArn!, { lb: c.loadBalancerArn ?? '', tg: c.targetGroupArn! }])).values()];
  // The target groups CloudWatch failed for keep their candidates' stored idle share (none for one never read), with the time
  // it was read, logged once a batch and said in the run once an error: the region is scanned all the same, as Google
  // Cloud's Monitoring failing (gcp-idle.ts).
  const unread = new Set<string>();
  const errors = new Map<string, Set<string>>(); // the error, cut -> the target groups it left unread
  const idle = pairs.length && ports.cloudwatch ? await idleHours(ports.cloudwatch, pairs, now, (targetGroups, err) => {
    const error = errorText(err).slice(0, 300);
    const left = errors.get(error) ?? errors.set(error, new Set()).get(error)!;
    for (const tg of targetGroups) {
      unread.add(tg);
      left.add(tg);
    }
    log?.warn('CloudWatchIdleFailed', { ...where, targetGroups: targetGroups.length, error });
  }) : new Map();
  const kept = unread.size ? (await storedIdle?.()) ?? new Map<string, IdleShare>() : new Map<string, IdleShare>();
  for (const c of measured) Object.assign(c, unread.has(c.targetGroupArn!) ? keptShare(kept.get(c.id)) : idle.get(c.targetGroupArn!) ?? {});
  if (errors.size) onProblems?.([...errors].map(([error, left]) => idleUnread(measured.filter((c) => left.has(c.targetGroupArn!)).length, error)));
  if (!standalone) return candidates;
  // A resource behind a target group a rule forwards to is its HTTP candidate's.
  const routed = new Set(rows.flatMap((r) => r.forward.all));
  const found = await standaloneRules(ports, where, { targetGroups: [...groups.values()], routed, groups: owners.asgs, services: owners.described });
  // Their idle share by the default signals of their type, the eligible and managed ones as for HTTP. A batch CloudWatch fails
  // for keeps its candidates' stored shares (none for one never read), said in the run: never an idle share it did not read.
  const read = found.rules.filter((c) => c.eligibility !== 'ineligible');
  if (read.length && ports.cloudwatch) {
    const { shares, failed } = await standaloneIdle(ports.cloudwatch, read, { now });
    const kept = failed.length ? (await storedIdle?.()) ?? new Map<string, IdleShare>() : new Map<string, IdleShare>();
    for (const c of read) {
      const { idleHours7d, idleReadAt } = shares.has(c.id) ? { idleHours7d: shares.get(c.id)!, idleReadAt: undefined } : keptShare(kept.get(c.id));
      Object.assign(c, { idleHours7d }, idleReadAt ? { idleReadAt } : {});
    }
    for (const f of failed) {
      found.problems.push(`the idle share of ${f.ids.length} standalone candidate${f.ids.length === 1 ? '' : 's'} could not be read: ${f.error}`);
      log?.warn('CloudWatchIdleFailed', { ...where, standalone: f.ids.length, error: f.error.slice(0, 300) });
    }
  }
  onStandalone?.({ problems: [...owners.problems, ...found.problems], unread: found.unread });
  return [...candidates, ...found.rules];
}

// One candidate per application target group, with every rule forwarding to it.
async function groupCandidate(arn: string, members: Row[], ctx: {
  where: { account: string; region: string };
  tags: Map<string, Record<string, string>>;
  weighted: Set<string>;
  elbv2: ScanPorts['elbv2'];
  ec2?: ScanPorts['ec2'];
  owners: Owners;
  clusters: Cluster[];
}): Promise<ScannedRule> {
  const first = members[0]!;
  const app = first.app!;
  const managedRules = members.filter((m) => m.managed);
  const base: ScannedRule = {
    id: arn,
    account: ctx.where.account,
    region: ctx.where.region,
    loadBalancer: first.lb.LoadBalancerName ?? '',
    loadBalancerArn: first.lb.LoadBalancerArn ?? '',
    listener: `${first.listener.Protocol}:${first.listener.Port}`,
    priority: first.rule.Priority ?? '',
    conditions: `${conditionsOf(first.rule)}${members.length > 1 ? ` (+${members.length - 1} rules)` : ''}`,
    hosts: [...new Set(members.flatMap((m) => hostsOf(m.rule)))],
    targetGroup: app.TargetGroupName ?? null,
    targetGroupArn: arn,
    backend: null,
    tags: tagValues([...new Set(members.map((m) => m.lb.LoadBalancerArn ?? ''))].map((a) => ctx.tags.get(a))
      .concat([ctx.tags.get(arn)], members.map((m) => ctx.tags.get(m.rule.RuleArn ?? '')))),
    rules: members.map(ruleRef),
    eligibility: 'eligible',
    idleHours7d: null,
    requests7d: null,
  };
  // What keeps the group from being napped as one workload, in order.
  const workloads = [...new Set(managedRules.map((m) => m.managed!))];
  const outside = members.filter((m) => !m.managed && !(m.shadowedBy && workloads.includes(m.shadowedBy)));
  const issue = members.some((m) => m.rule.IsDefault) ? 'listener default action (not supported yet)'
    // Napping one workload would leave the other's rules in front of a stopped backend.
    : workloads.length > 1 ? `rules of ${workloads.length} workloads share the target group (${workloads.join(', ')})`
    : managedRules.length && outside.length ? `${outside.length} of ${members.length} rules sharing the target group are not part of the workload`
    : ctx.weighted.has(arn) ? 'target group also in a weighted forward'
    : new Set(members.map((m) => m.lb.LoadBalancerArn)).size > 1 ? 'target group used by several load balancers'
    : members.length > MAX_RULES ? `more than ${MAX_RULES} rules`
    : null;
  const backend = await backendOf(ctx.elbv2, app, ctx.owners, ctx.clusters, ctx.tags.get(arn) ?? {}, ctx.ec2);
  if (managedRules.length) {
    return { ...base, eligibility: 'managed', workloadId: managedRules[0]!.managed, backend: typeof backend === 'string' ? null : backend, ...(issue ? { reason: issue } : {}) };
  }
  if (issue) return { ...base, eligibility: 'ineligible', reason: issue };
  return typeof backend === 'string' ? { ...base, eligibility: 'ineligible', reason: backend } : { ...base, backend };
}

// A rule that forwards to no single application target group: a candidate of its own, never eligible.
function ruleCandidate(row: Row, where: { account: string; region: string }, tags: Map<string, Record<string, string>>, groups: Map<string, TargetGroup>): ScannedRule {
  const { lb, rule, forward } = row;
  const group = forward.groups.length === 1 ? groups.get(forward.groups[0]!) : undefined;
  const reason = forward.type !== 'forward' ? REASONS[forward.type ?? ''] ?? `${forward.type} action`
    : forward.groups.length !== 1 ? 'weighted forward to several target groups'
    : !group ? 'target group not found'
    : group.TargetType === 'lambda' ? 'Lambda target group'
    : group.TargetType === 'alb' ? 'load balancer target group'
    : 'application target group not found';
  return {
    id: rule.RuleArn ?? '',
    account: where.account,
    region: where.region,
    loadBalancer: lb.LoadBalancerName ?? '',
    loadBalancerArn: lb.LoadBalancerArn ?? '',
    listener: `${row.listener.Protocol}:${row.listener.Port}`,
    priority: rule.Priority ?? '',
    conditions: conditionsOf(rule),
    hosts: hostsOf(rule),
    targetGroup: group?.TargetGroupName ?? null,
    targetGroupArn: group?.TargetGroupArn ?? null,
    backend: null,
    tags: tagValues([tags.get(lb.LoadBalancerArn ?? ''), group ? tags.get(group.TargetGroupArn ?? '') : undefined, tags.get(rule.RuleArn ?? '')]),
    rules: [ruleRef(row)],
    // A managed rule that no longer forwards to its application waits for offboarding.
    ...(row.managed ? { eligibility: 'managed' as const, workloadId: row.managed, reason } : { eligibility: 'ineligible' as const, reason }),
    idleHours7d: null,
    requests7d: null,
  };
}

// Every value of each tag over the load balancer, target group and rule: a tag criterion matches any of the three.
function tagValues(sets: (Record<string, string> | undefined)[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const set of sets) {
    for (const [key, value] of Object.entries(set ?? {})) {
      out[key] ??= [];
      if (!out[key].includes(value)) out[key].push(value);
    }
  }
  return out;
}

// The backend behind a target group (Auto Scaling group, ECS service, Kubernetes owner or instance), or why there is none.
async function backendOf(
  elbv2: ScanPorts['elbv2'],
  group: TargetGroup,
  owners: Owners,
  clusters: Cluster[],
  tags: Record<string, string>,
  ec2?: ScanPorts['ec2'],
): Promise<string | { kind: BackendKind; id: string; arn?: string } | KubernetesBackend> {
  const arn = group.TargetGroupArn ?? '';
  const asg = owners.groups.get(arn);
  if (asg?.cluster) return `the Auto Scaling group ${asg.name} holds nodes of EKS cluster ${asg.cluster}: never napped (its pods are Kubernetes workloads)`;
  if (asg) return { kind: 'asg', id: asg.name, ...(asg.arn ? { arn: asg.arn } : {}) };
  const service = owners.services.get(arn);
  if (service) return { kind: 'ecs', id: service, arn: service };
  const { TargetHealthDescriptions = [] } = await elbv2.describeTargetHealth({ TargetGroupArn: arn });
  const ids = TargetHealthDescriptions.map((d) => d.Target?.Id).filter((id): id is string => Boolean(id));
  if (!ids.length) return 'no backend: no registered target, Auto Scaling group or ECS service';
  // Pods (the controller's tags, else IP targets among a cluster's pods): their owner, or why it cannot be napped.
  const kubernetes = clusters.length ? await kubernetesBackend(clusters, { arn, type: group.TargetType, vpcId: group.VpcId, tags, targets: ids }) : null;
  if (kubernetes) return kubernetes;
  if (group.TargetType === 'ip') return 'IP targets without an ECS service';
  // Instance targets in a region with clusters may be their nodes (a NodePort Service, a TargetGroupBinding in instance
  // mode): never stopped as instances. A role that may not describe them (before 0.10.0) lists no cluster either.
  if (clusters.length && ec2) {
    const nodes: { id: string; cluster: string }[] = [];
    for (const batch of chunks(ids, 100)) {
      const { Reservations = [] } = await ec2.describeInstances({ InstanceIds: batch }).catch(() => ({ Reservations: [] }));
      for (const i of Reservations.flatMap((r) => r.Instances ?? [])) {
        const cluster = nodeClusterOf(i.Tags);
        if (cluster && i.InstanceId) nodes.push({ id: i.InstanceId, cluster });
      }
    }
    if (nodes.length) return `targets ${nodes.slice(0, 5).map((n) => n.id).join(', ')} are nodes of EKS cluster ${nodes[0]!.cluster} (a NodePort Service or a TargetGroupBinding in instance mode): not traced to their pods yet, never napped as instances`;
  }
  // The instance's ARN in the target group's partition, region and account.
  const [, partition, , region, account] = arn.split(':');
  return { kind: 'instance', id: ids[0]!, arn: `arn:${partition}:ec2:${region}:${account}:instance/${ids[0]}` };
}
