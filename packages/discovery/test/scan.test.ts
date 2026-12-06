import { describe, expect, it } from 'vitest';
import { scanRegion, type ScanPorts } from '../src/scan.js';
import type { ScannedRule } from '../src/types.js';
import { BATCH_ASG_ARN, P, RULES, TGS, scanPorts } from './scan-fakes.js';

const NOW = () => Date.UTC(2026, 9, 4, 12, 30);
const WHERE = { account: '111122223333', region: 'eu-west-1' };
// Target group candidates by target group name, rule candidates by rule ARN.
const byKey = (candidates: ScannedRule[]): Record<string, ScannedRule> =>
  Object.fromEntries(candidates.map((c) => [c.id.includes(':targetgroup/') ? c.targetGroup ?? c.id : c.id, c]));

// A region with one load balancer and `n` eligible target groups g0, g1, …, a rule and an instance each.
function manyGroups(n: number) {
  const lb = `${P}:loadbalancer/app/many/1`;
  const listener = `${P}:listener/app/many/1/l443`;
  const arn = (i: number) => `${P}:targetgroup/g${i}/1`;
  const groups = Array.from({ length: n }, (_, i) => ({ TargetGroupArn: arn(i), TargetGroupName: `g${i}`, TargetType: 'instance' }));
  const rules = groups.map((g, i) => ({ RuleArn: `rule-${i}`, Priority: String(i + 1), Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [`g${i}.example.com`] } }], Actions: [{ Type: 'forward', Order: 1, TargetGroupArn: g.TargetGroupArn }] }));
  const ports: ScanPorts = {
    elbv2: {
      async describeLoadBalancers() { return { LoadBalancers: [{ LoadBalancerArn: lb, LoadBalancerName: 'many', Type: 'application' }] }; },
      async describeListeners() { return { Listeners: [{ ListenerArn: listener, Port: 443, Protocol: 'HTTPS' }] }; },
      async describeRules() { return { Rules: rules }; },
      async describeTags({ ResourceArns }) { return { TagDescriptions: ResourceArns.map((ResourceArn) => ({ ResourceArn, Tags: [] })) }; },
      async describeTargetGroups() { return { TargetGroups: groups }; },
      async describeTargetHealth({ TargetGroupArn }) { return { TargetHealthDescriptions: [{ Target: { Id: `i-${TargetGroupArn.split('/')[1]}` } }] }; },
    },
  };
  return { ports, arn };
}

describe('scanRegion', () => {
  it('gives one candidate per application target group, and one per rule that forwards to none', async () => {
    const found = byKey(await scanRegion(scanPorts().ports, WHERE, { now: NOW }));
    expect(Object.keys(found).sort()).toEqual(['api', 'batch', 'demo-app', 'empty', 'orphan', 'r-canary', 'r-default', 'r-fixed', 'r-fn', 'r80', 'shared', 'shop']);
    expect([found['demo-app']!.eligibility, found['demo-app']!.workloadId]).toEqual(['managed', 'demo']);
    // Each backend with its ARN (the dashboard shows it).
    expect([found.shop!.eligibility, found.shop!.backend]).toEqual(['eligible', { kind: 'instance', id: 'i-shop', arn: 'arn:aws:ec2:eu-west-1:111122223333:instance/i-shop' }]);
    expect(found.api!.backend).toEqual({ kind: 'ecs', id: 'arn:aws:ecs:eu-west-1:111122223333:service/main/api', arn: 'arn:aws:ecs:eu-west-1:111122223333:service/main/api' });
    expect(found.batch!.backend).toEqual({ kind: 'asg', id: 'batch-asg', arn: BATCH_ASG_ARN });
    expect([found.shared!.eligibility, found.shared!.rules.map((r) => r.id)]).toEqual(['eligible', ['r-shared-1', 'r-shared-2']]);
    const reasons = Object.fromEntries(Object.entries(found).filter(([, c]) => c.eligibility === 'ineligible').map(([k, c]) => [k, c.reason]));
    expect(reasons).toEqual({
      r80: 'redirect action',
      'r-canary': 'weighted forward to several target groups',
      'r-fn': 'Lambda target group',
      orphan: 'IP targets without an ECS service',
      empty: 'no backend: no registered target, Auto Scaling group or ECS service',
      'r-fixed': 'fixed response',
      'r-default': 'fixed response',
    });
    expect('r-admin' in found).toBe(false);
  });

  it('stamps the account and region, and describes listener, conditions and target group', async () => {
    const found = byKey(await scanRegion(scanPorts().ports, WHERE, { now: NOW }));
    const shop = found.shop!;
    expect([shop.id, shop.account, shop.region]).toEqual([TGS.shop!.TargetGroupArn, '111122223333', 'eu-west-1']);
    // No suggested workload id: the router derives it, and the target group name is the default name (router 0.20.0).
    expect({ lb: shop.loadBalancer, listener: shop.listener, priority: shop.priority, conditions: shop.conditions, tg: shop.targetGroup, suggested: 'suggestedId' in shop })
      .toEqual({ lb: 'web', listener: 'HTTPS:443', priority: '20', conditions: 'host shop.example.com | www.shop.example.com', tg: 'shop', suggested: false });
    expect(found.shared!.conditions).toBe('host a.example.com (+1 rules)');
    expect(found.api!.conditions).toBe('path /api/*');
    expect(found['r-default']!.conditions).toBe('default');
  });

  it('extracts the host names of host-header conditions, in both condition formats', async () => {
    const found = byKey(await scanRegion(scanPorts().ports, WHERE, { now: NOW }));
    expect(found.shop!.hosts).toEqual(['shop.example.com', 'www.shop.example.com']);
    expect(found.batch!.hosts).toEqual(['batch.example.com']);
    expect(found.shared!.hosts).toEqual(['a.example.com', 'b.example.com']);
    expect(found.api!.hosts).toEqual([]);
  });

  it('keeps every value a tag has on the load balancer, the target group or the rules', async () => {
    const { ports, calls } = scanPorts();
    const found = byKey(await scanRegion(ports, WHERE, { now: NOW }));
    expect(found.shop!.tags).toEqual({ env: ['dev', 'preview'], team: ['web', 'shop'] });
    expect(found.api!.tags).toEqual({ env: ['dev'], team: ['web'] });
    expect(calls.tagBatches.every((n) => n <= 20)).toBe(true);
  });

  it('counts the idle hours of the last 7 days for eligible and managed target groups only', async () => {
    const { ports, calls } = scanPorts({ hourly: { 'targetgroup/shop/1': [5, 0, 3], 'targetgroup/demo-app/1': [] } });
    const found = byKey(await scanRegion(ports, WHERE, { now: NOW }));
    expect([found.shop!.idleHours7d, found.shop!.requests7d]).toEqual([166, 8]);
    expect([found['demo-app']!.idleHours7d, found['demo-app']!.requests7d]).toEqual([168, 0]);
    expect(found['r-fn']!.idleHours7d).toBeNull();
    expect(calls.metricQueries).toBe(5);
  });

  // B9 (cloud duplication design §4): as Google Cloud's Monitoring (gcp-idle.ts), a CloudWatch that fails never fails the region.
  it('keeps the stored idle share of the target groups CloudWatch fails for, says it once a batch, and scans on', async () => {
    const { ports } = scanPorts();
    ports.cloudwatch = { async getMetricData() { throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }); } };
    const warned: [string, object | undefined][] = [];
    let reads = 0;
    const storedIdle = async () => {
      reads += 1;
      return new Map([[TGS.shop!.TargetGroupArn!, { idleHours7d: 120, requests7d: 40 }]]);
    };
    const found = byKey(await scanRegion(ports, WHERE, { now: NOW, storedIdle, log: { warn: (event, data) => warned.push([event, data]) } }));
    expect(Object.keys(found)).toHaveLength(12);
    expect([found.shop!.idleHours7d, found.shop!.requests7d]).toEqual([120, 40]);
    // Never read before: none.
    expect([found['demo-app']!.idleHours7d, found['demo-app']!.requests7d]).toEqual([null, null]);
    expect(warned).toEqual([['CloudWatchIdleFailed', { ...WHERE, targetGroups: 5, error: 'ThrottlingException: Rate exceeded' }]]);
    expect(reads).toBe(1);
    // Without the stored shares (the estimate's scan), none either.
    expect(byKey(await scanRegion(ports, WHERE, { now: NOW })).shop!.idleHours7d).toBeNull();
  });

  it('reads the stored idle shares only when CloudWatch fails', async () => {
    let reads = 0;
    const found = byKey(await scanRegion(scanPorts({ hourly: { 'targetgroup/shop/1': [5, 0, 3] } }).ports, WHERE, { now: NOW, storedIdle: async () => { reads += 1; return new Map(); } }));
    expect([found.shop!.idleHours7d, reads]).toEqual([166, 0]);
  });

  // CloudWatch is asked 500 target groups at a time: only the batch it failed for keeps the stored shares.
  it('keeps the stored idle share of the batch CloudWatch failed for only, a stored 0 as it is, the next batch taking CloudWatch\'s', async () => {
    const { ports, arn } = manyGroups(501);
    let asked = 0;
    ports.cloudwatch = {
      async getMetricData({ MetricDataQueries }) {
        asked += 1;
        if (asked === 1) throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' });
        return { MetricDataResults: MetricDataQueries.map((q) => ({ Id: q.Id, Values: [5, 0, 3] })) };
      },
    };
    const stored = new Map([[arn(0), { idleHours7d: 0, requests7d: 1200 }], [arn(1), { idleHours7d: 168, requests7d: 0 }], [arn(500), { idleHours7d: 1, requests7d: 1 }]]);
    const warned: [string, object | undefined][] = [];
    const found = byKey(await scanRegion(ports, WHERE, { now: NOW, storedIdle: async () => stored, log: { warn: (event, data) => warned.push([event, data]) } }));
    expect(asked).toBe(2);
    expect([0, 1, 2, 499, 500].map((i) => [found[`g${i}`]!.idleHours7d, found[`g${i}`]!.requests7d])).toEqual([[0, 1200], [168, 0], [null, null], [null, null], [166, 8]]);
    expect(warned).toEqual([['CloudWatchIdleFailed', { ...WHERE, targetGroups: 500, error: 'ThrottlingException: Rate exceeded' }]]);
  });

  // The account's shares are read from the store only then: a store that fails fails the region, as before B9.
  it('fails the region with the store\'s error when the stored idle shares can\'t be read while CloudWatch fails', async () => {
    const { ports } = scanPorts();
    ports.cloudwatch = { async getMetricData() { throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }); } };
    const storeError = Object.assign(new Error('Throughput exceeds the current capacity of your table'), { name: 'ProvisionedThroughputExceededException' });
    await expect(scanRegion(ports, WHERE, { now: NOW, storedIdle: async () => { throw storeError; } })).rejects.toBe(storeError);
  });

  // Said on the run (the backlog's row after B9): the log line alone left a refusal that lasts unseen.
  it('tells the run the idle share CloudWatch failed for, and a kept share keeps the time it was read', async () => {
    const { ports } = scanPorts();
    ports.cloudwatch = { async getMetricData() { throw Object.assign(new Error('Rate exceeded'), { name: 'ThrottlingException' }); } };
    const told: string[][] = [];
    const storedIdle = async () => new Map([[TGS.shop!.TargetGroupArn!, { idleHours7d: 120, requests7d: 40, idleReadAt: '2026-10-03T12:00:00.000Z' }]]);
    const found = byKey(await scanRegion(ports, WHERE, { now: NOW, storedIdle, onProblems: (problems) => told.push(problems) }));
    expect(told).toEqual([['the idle share of 5 HTTP candidates could not be read: ThrottlingException: Rate exceeded']]);
    expect([found.shop!.idleHours7d, found.shop!.idleReadAt]).toEqual([120, '2026-10-03T12:00:00.000Z']);
    // Never read before: no share, and no time.
    expect('idleReadAt' in found['demo-app']!).toBe(false);
  });

  it('says one problem an error whatever the batches, its text cut at 300 characters, and none when CloudWatch answers', async () => {
    const { ports } = manyGroups(1001);
    let asked = 0;
    ports.cloudwatch = {
      async getMetricData({ MetricDataQueries }) {
        asked += 1;
        if (asked <= 2) throw Object.assign(new Error(`not authorized to perform: cloudwatch:GetMetricData ${'x'.repeat(400)}`), { name: 'AccessDenied' });
        return { MetricDataResults: MetricDataQueries.map((q) => ({ Id: q.Id, Values: [5, 0, 3] })) };
      },
    };
    const told: string[][] = [];
    const found = byKey(await scanRegion(ports, WHERE, { now: NOW, onProblems: (problems) => told.push(problems) }));
    expect(told).toEqual([[`the idle share of 1000 HTTP candidates could not be read: ${`AccessDenied: not authorized to perform: cloudwatch:GetMetricData ${'x'.repeat(400)}`.slice(0, 300)}`]]);
    // A share CloudWatch gave carries no time: it was read at this scan, which the account's scan state dates.
    expect([found.g1000!.idleHours7d, 'idleReadAt' in found.g1000!]).toEqual([166, false]);
    told.length = 0;
    await scanRegion(scanPorts().ports, WHERE, { now: NOW, onProblems: (problems) => told.push(problems) });
    expect(told).toEqual([]);
  });

  it('gives a managed group the backend of its application target group, for backend type filters', async () => {
    const found = byKey(await scanRegion(scanPorts().ports, WHERE, { now: NOW }));
    expect(found['demo-app']!.backend).toEqual({ kind: 'instance', id: 'i-demo', arn: 'arn:aws:ec2:eu-west-1:111122223333:instance/i-demo' });
    expect(found['demo-app']!.reason).toBeUndefined();
  });

  it('reports a managed rule that no longer forwards to its application, with the reason', async () => {
    const rule = RULES[Object.keys(RULES)[1]!]![0]!;
    const awake = rule.Actions;
    rule.Actions = [{ Type: 'redirect', Order: 1 }];
    try {
      const found = byKey(await scanRegion(scanPorts().ports, WHERE, { now: NOW }));
      expect([found['r-demo']!.eligibility, found['r-demo']!.workloadId, found['r-demo']!.reason]).toEqual(['managed', 'demo', 'redirect action']);
    } finally {
      rule.Actions = awake;
    }
  });

  it('reports the application target group of a sleeping managed workload, not the waker', async () => {
    const rule = RULES[Object.keys(RULES)[1]!]![0]!;
    const awake = rule.Actions;
    rule.Actions = [{ Type: 'forward', Order: 1, ForwardConfig: { TargetGroups: [{ TargetGroupArn: TGS.demo!.TargetGroupArn, Weight: 0 }, { TargetGroupArn: TGS.waker!.TargetGroupArn, Weight: 1 }] } }];
    try {
      const found = byKey(await scanRegion(scanPorts().ports, WHERE, { now: NOW }));
      expect([found['demo-app']!.targetGroup, found['demo-app']!.eligibility]).toEqual(['demo-app', 'managed']);
    } finally {
      rule.Actions = awake;
    }
  });
});
