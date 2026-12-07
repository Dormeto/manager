// The AWS onboarder's refusals as the manager reads them (router README, "The onboarder's refusals"; vision refusals design
// §1). The operations engine is the manager's only caller of the onboarder: its `preview`, `onboard` and `offboard` steps,
// for a target group or a standalone resource (the API calls the controller alone, and nothing calls `repair`). Each call
// goes through @dormeto/fleet's router caller, which sends `refusals: true` and reads `{ refused: { code, message } }` back as
// an error with that message and code. So a step the onboarder refuses fails at once with the onboarder's words, the
// operation's error naming the step, and is never tried again: the engine tries again only what AWS names transient.
//
// These tests drive the router's own onboarder (lambda/src/lib/onboarding.mjs over its test account, account-fake.mjs)
// behind a Lambda-shaped invoke: what it answers is the invocation's payload, what it throws a function error. Each refusal
// is asked twice: of the onboarder as it is, and of one that never sees the flag, which throws as a router before these
// answers does. The operation reads the same either way. Skipped without the router's checkout, or with one from before the
// onboarder's answers.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Candidate, DiscoveryStore } from '@dormeto/discovery';
import { functionInvoker } from '../src/aws.js';
import { createEngine, type RouterRef } from '../src/engine.js';
import { createInstaller } from '../src/installer.js';
import { createRecords } from '../src/records.js';
import { fakeDynamo } from './dynamo-fake.js';
import { fakeEks } from './eks-fake.js';
import { fakeInstallAccount } from './install-fake.js';
import { fakeKubeAccount } from './kube-proxy-fake.js';

const ROUTER = resolve(import.meta.dirname, '../../../../router/lambda');
const ONBOARDING = resolve(ROUTER, 'src/lib/onboarding.mjs');
const ACCOUNT_FAKE = resolve(ROUTER, 'test/account-fake.mjs');
const answersRefusals = existsSync(ONBOARDING) && existsSync(ACCOUNT_FAKE) && readFileSync(ONBOARDING, 'utf8').includes('event?.refusals !== true');

type Json = Record<string, any>;
interface RouterOnboarding {
  createOnboarding(deps: Json): { act(event: Json): Promise<Json>; onboard(input: Json): Promise<Json> };
  workloadIdOf(arn: string): string;
}
interface RouterAccount { fakeAccount(): Json; WAKER_ARN: string; LB: string }
const router = (answersRefusals ? { ...await import(/* @vite-ignore */ ONBOARDING), ...await import(/* @vite-ignore */ ACCOUNT_FAKE) } : null) as (RouterOnboarding & RouterAccount) | null;

const T0 = Date.UTC(2026, 11, 7, 12, 0);
const ACCOUNT = '111122223333';
const REGION = 'eu-west-1';
const DEV_ROUTER: RouterRef = {
  name: 'dmt-dev', account: ACCOUNT, region: REGION, controller: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dmt-dev-controller`,
  onboarder: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dmt-dev-onboarder`, source: 'terraform',
};
const INSTANCE = `arn:aws:ec2:${REGION}:${ACCOUNT}:instance/i-0bbb`;

// A customer's shop (an instance behind a target group, one rule) and a lone instance, in the router's test account; the
// engine over them. `flag: false`: the onboarder never sees `refusals`, and throws its refusals.
function setup({ flag = true } = {}) {
  const r = router!;
  const a = r.fakeAccount();
  const tg: string = a.customer.targetGroup('shop-app', { targets: [{ Id: 'i-0aaa' }] });
  a.customer.instance('i-0aaa', { tags: { Name: 'shop' } });
  a.customer.instance('i-0bbb', { tags: { Name: 'batch' } });
  const rule: string = a.customer.rule(10, tg, { host: 'shop.example.com' });
  let now = T0;
  const onboarding = r.createOnboarding({
    elbv2: a.elbv2, ec2: a.ec2, autoscaling: a.autoscaling, ecs: a.ecs, rds: a.rds, lambda: a.lambda, store: a.store,
    router: { name: 'dmt-dev', wakerFunctionName: 'dmt-dev-waker', wakerFunctionArn: r.WAKER_ARN },
    now: () => now, sleep: async () => {}, log: { info() {}, warn() {}, error() {} },
  });
  // The controller, as far as the steps around the onboarder's read it: the workload awake, written by the manager, with the
  // pause the store holds of it as the router shows one (the operation's own, then the onboarder's, which replaces it).
  const controller = (event: Json): Json => {
    const pause = a.items.get(`${event.workloadId}/PAUSE`);
    switch (event.action) {
      case 'status':
        // As the controller answers a workload it no longer has.
        if (!a.items.has(`${event.workloadId}/CFG`)) throw new Error(`no workload ${event.workloadId}`);
        return {
          state: 'AWAKE', name: 'shop', source: 'manager', route: 'app', issues: [], targetGroupArn: tg, rules: [{ arn: rule }], settings: { wakeTimeoutSeconds: 600 },
          pauses: pause ? [{ scope: 'workload', by: pause.by, at: new Date(pause.at).toISOString(), reason: pause.reason, until: null, keepAsleep: pause.keepAsleep === true }] : [],
        };
      case 'pause':
        a.items.set(`${event.workloadId}/PAUSE`, { by: event.by, at: now, reason: event.reason, keepAsleep: event.keepAsleep === true });
        return { pause: {}, woken: [] };
      default: throw new Error(`unknown action: ${event.action}`);
    }
  };
  // The two functions as Lambda runs them: an answer is the payload, a thrown error a function error with its message.
  const asked: { fn: string; event: Json; answer: Json; functionError?: string }[] = [];
  const bytes = (value: unknown) => new Uint8Array(Buffer.from(JSON.stringify(value)));
  const invoke = functionInvoker(async (input) => {
    const fn = input.FunctionName.split(':').at(-1)!;
    const event = JSON.parse(Buffer.from(input.Payload).toString()) as Json;
    const { refusals: _flag, ...unflagged } = event;
    try {
      const answer = fn.endsWith('-onboarder') ? await onboarding.act(flag ? event : unflagged) : controller(event);
      asked.push({ fn, event, answer });
      return { Payload: bytes(answer) };
    } catch (err) {
      const answer = { errorType: (err as Error).name, errorMessage: (err as Error).message };
      asked.push({ fn, event, answer, functionError: 'Unhandled' });
      return { Payload: bytes(answer), FunctionError: 'Unhandled' };
    }
  });
  const dynamo = fakeDynamo();
  const records = createRecords({ dynamo, table: 't', now: () => now });
  const candidates: Json[] = [
    { id: tg, account: ACCOUNT, region: REGION, targetGroup: 'shop-app', targetGroupArn: tg, loadBalancer: 'shop', loadBalancerArn: r.LB, backend: { kind: 'instance', id: 'i-0aaa' }, eligibility: 'eligible', status: 'pending-onboarding', history: [] },
    { id: INSTANCE, account: ACCOUNT, region: REGION, kind: 'standalone', resourceArn: INSTANCE, backend: { kind: 'instance', id: 'i-0bbb' }, eligibility: 'eligible', status: 'pending-onboarding', history: [] },
  ];
  const discovery = {
    getCandidate: async (id: string) => (candidates.find((c) => c.id === id) ?? null) as Candidate | null,
    replaceCandidates: async () => {},
  } as unknown as DiscoveryStore;
  const eks = fakeEks([]);
  let ids = 0;
  const engine = createEngine({
    records, discovery, routers: async () => [DEV_ROUTER],
    target: async () => ({ eks, installer: (options) => createInstaller(fakeInstallAccount().ports, options), kubeProxies: { ...fakeKubeAccount([], { now: () => now }).ports, eks }, invoke }),
    bundle: async () => { throw new Error('a Terraform router is never installed'); },
    settings: { env: 'dev', principals: [], routerSettings: { ipListsCatalog: '', ipListsBucket: '', checkSchedule: 'rate(5 minutes)', ipLists: '[]', noWakeRules: '[]', metrics: 'false', managerBus: '', commandRole: 'DmtCommandRole' } },
    start: async (op) => `arn:execution:${op.id}`, now: () => now, newId: () => `op${++ids}`, log: { info() {}, warn() {}, error() {} },
  });
  // The workflow's loop; `before` runs once, when the named step is the next one.
  async function drive(id: string, before?: { step: string; run: () => unknown }) {
    let ran = false;
    for (let i = 0; i < 200; i += 1) {
      const op = (await records.getOperation(id))!;
      if (before && !ran && op.steps[op.cursor]?.name === before.step) {
        ran = true;
        await before.run();
      }
      const result = await engine.next(id);
      if (result.done) return { result, op: (await records.getOperation(id))! };
      now += (result.waitSeconds ?? 0) * 1000;
    }
    throw new Error('the operation never finished');
  }
  const onboarder = () => asked.filter((x) => x.fn === 'dmt-dev-onboarder');
  return { a, tg, rule, onboarding, engine, drive, asked, onboarder, workloadId: r.workloadIdOf(tg) };
}
type World = ReturnType<typeof setup>;

const onboardedAs = (id: string) => (s: World) => s.onboarding.onboard({ workloadId: id, targetGroupArn: s.tg, by: 'ops' });
const offboard = (s: World) => s.engine.create('offboard', { router: 'dmt-dev', account: ACCOUNT, region: REGION, workloadId: 'shop' }, 'ops@example.com');
const onboard = (input: Json = {}) => (s: World) => s.engine.create('onboard', { candidateId: s.tg, name: 'Shop', settings: {}, ...input }, 'ops@example.com');

// What a failed offboarding ends with, after the router's words, when the workload is left paused for it (the engine reads the
// router's status): the onboarder's own pause, written before it answers, which also holds the scheduled wakes; or the one the
// operation's pause step asked, when the onboarder refused before writing its own.
const PAUSED = '; the workload stays paused (reason offboarding): never napped until it is resumed or offboarded again';
const PAUSED_ASLEEP = '; the workload stays paused (reason offboarding): never napped and its scheduled wakes held until it is resumed or offboarded again';

// Each refusal of the router's table that an operation can meet: what to arrange, the operation, what happens before one of
// its steps, the step that asks the onboarder, and the code and words of its answer; `kept`: what the operation adds to them.
interface Case { arrange?: (s: World) => unknown; start: (s: World) => Promise<{ id: string }>; before?: { step: string; run: (s: World) => unknown }; step: string; action: string; code: string; message: (s: World) => string; kept?: string }
const REFUSALS: Record<string, Case> = {
  'a preview with a database RDS does not find': {
    start: onboard({ databases: [{ kind: 'rds-instance', id: 'gone' }] }),
    step: 'preview', action: 'preview', code: 'invalid', message: () => 'DBInstanceNotFoundFault',
  },
  // The API refuses such an entry before any operation starts (api operations-api.test.ts): met only by an operation
  // another caller created.
  'a preview with a database entry that names no id': {
    arrange: (s) => { s.a.customer.database('rds-instance', 'first-of-the-region'); },
    start: onboard({ databases: [{ kind: 'rds-instance' }] }),
    step: 'preview', action: 'preview', code: 'invalid', message: () => 'databases: an entry needs an id: the RDS instance or cluster identifier',
  },
  'an onboarding whose backends went after its preview': {
    start: onboard(),
    before: { step: 'onboard', run: (s) => { s.a.state.targetGroups.get(s.tg).targets = []; } },
    step: 'onboard', action: 'onboard', code: 'invalid', message: (s) => `cannot onboard ${s.workloadId}: no backend: no instance, Auto Scaling group or ECS service feeds the target group`,
  },
  'an onboarding of a target group that became another workload after its preview': {
    start: onboard(),
    before: { step: 'onboard', run: onboardedAs('shop') },
    step: 'onboard', action: 'onboard', code: 'conflict', message: (s) => `cannot onboard ${s.workloadId}: the target group is already workload shop; instance i-0aaa belongs to workload shop`,
  },
  'an onboarding of a standalone resource that was onboarded after its preview': {
    start: (s) => s.engine.create('onboard', { candidateId: INSTANCE, settings: {} }, 'ops@example.com'),
    before: { step: 'onboard', run: (s) => s.onboarding.onboard({ resourceArn: INSTANCE, name: 'Batch' }) },
    step: 'onboard', action: 'onboard', code: 'conflict', message: () => `cannot onboard ${router!.workloadIdOf(INSTANCE)}: instance i-0bbb is already onboarded: workload Batch (${router!.workloadIdOf(INSTANCE)})`,
  },
  // The controller's status says awake and the manager's: the onboarder reads the workload itself.
  'an offboarding of a workload that is not awake': {
    arrange: async (s) => {
      await onboardedAs('shop')(s);
      s.a.items.get('shop/RUN').state = 'ASLEEP';
    },
    start: offboard, step: 'offboard', action: 'offboard', code: 'conflict', message: () => 'cannot offboard shop: it is ASLEEP, wake it first', kept: PAUSED_ASLEEP,
  },
  'an offboarding of a workload Terraform wrote': {
    arrange: async (s) => {
      await onboardedAs('shop')(s);
      delete s.a.items.get('shop/CFG').source;
    },
    // Refused before the onboarder's pause: the operation's own stays.
    start: offboard, step: 'offboard', action: 'offboard', code: 'conflict', message: () => 'cannot offboard shop: written by Terraform, remove its workload module instead', kept: PAUSED,
  },
};

describe.skipIf(!router)('the AWS onboarder\'s refusals, in an operation', () => {
  for (const [name, c] of Object.entries(REFUSALS)) {
    it(`${name}: the ${c.step} step fails with the onboarder's words, once, as it did when the onboarder threw them${c.kept ? ', and says the workload stays paused' : ''}`, async () => {
      const failed = async (flag: boolean) => {
        const s = setup({ flag });
        await c.arrange?.(s);
        const { id } = await c.start(s);
        const { result, op } = await s.drive(id, c.before && { step: c.before.step, run: () => c.before!.run(s) });
        const step = op.steps.find((x) => x.name === c.step)!;
        return { s, result, op, step, last: s.onboarder().at(-1)! };
      };
      const answered = await failed(true);
      const message = c.message(answered.s);
      const said = `${message}${c.kept ?? ''}`;
      // The manager asked for refusals, and the onboarder's invocation succeeded with one.
      expect([answered.last.event.action, answered.last.event.refusals, answered.last.functionError]).toEqual([c.action, true, undefined]);
      expect(answered.last.answer).toEqual({ refused: { code: c.code, message } });
      // The step and the operation say the onboarder's words, the step named; one attempt, no retry, nothing held.
      expect(answered.result).toEqual({ done: true, status: 'failed' });
      expect([answered.op.status, answered.op.error]).toEqual(['failed', `${c.step}: ${said}`]);
      expect([answered.step.status, answered.step.detail, answered.step.attempts, answered.step.retries]).toEqual(['failed', said, 1, undefined]);
      expect(answered.op.holds).toEqual({ locks: [], slots: [] });
      expect(answered.s.onboarder().filter((x) => x.event.action === c.action)).toHaveLength(1);
      // A router that throws its refusals (a function error): the same step, the same words.
      const thrown = await failed(false);
      expect([thrown.last.functionError, thrown.last.answer.errorMessage]).toEqual(['Unhandled', message]);
      expect([thrown.op.error, thrown.step.status, thrown.step.detail, thrown.step.attempts, thrown.step.retries]).toEqual([answered.op.error, 'failed', said, 1, undefined]);
    });
  }

  it('a preview\'s problems stay an answer: the preview step fails with them, no refusal read', async () => {
    const s = setup();
    s.a.state.targetGroups.get(s.tg).targets = [];
    const { id } = await onboard()(s);
    const { op } = await s.drive(id);
    const preview = s.onboarder().at(-1)!;
    expect([preview.event.action, preview.answer.ok, preview.answer.refused, preview.functionError]).toEqual(['preview', false, undefined, undefined]);
    expect(op.error).toBe('preview: no backend: no instance, Auto Scaling group or ECS service feeds the target group');
  });

  it('a failure stays a function error: the step fails with its words, the flag changing nothing', async () => {
    const failures: [string, (s: World) => unknown, (s: World) => Promise<{ id: string }>, string, (s: World) => string, string?][] = [
      ['an onboarding AWS throttles, undone', (s) => { s.a.state.fail.createRule = new Error('Rate exceeded'); }, onboard(), 'onboard', (s) => `cannot onboard ${s.workloadId}: Rate exceeded (undone)`],
      ['an offboarding left incomplete', async (s) => {
        await onboardedAs('shop')(s);
        s.a.state.fail.deleteTargetGroup = new Error('Throttling');
      }, offboard, 'offboard', () => 'offboard of shop incomplete: waker target group: Throttling', PAUSED_ASLEEP],
    ];
    for (const [name, arrange, start, stepName, message, kept = ''] of failures) {
      for (const flag of [true, false]) {
        const s = setup({ flag });
        await arrange(s);
        const { op } = await s.drive((await start(s)).id);
        const last = s.onboarder().at(-1)!;
        expect([last.functionError, last.answer.errorMessage], name).toEqual(['Unhandled', message(s)]);
        expect([op.error, op.steps.find((x) => x.name === stepName)!.status], name).toEqual([`${stepName}: ${message(s)}${kept}`, 'failed']);
      }
    }
  });

  it('an onboarding and an offboarding the onboarder accepts succeed, each of its three actions asked for refusals', async () => {
    const s = setup();
    expect((await s.drive((await onboard()(s)).id)).result).toEqual({ done: true, status: 'succeeded' });
    expect((await s.a.store.getConfig(s.workloadId)).appTargetGroupArn).toBe(s.tg);
    const gone = await s.engine.create('offboard', { router: 'dmt-dev', account: ACCOUNT, region: REGION, workloadId: s.workloadId }, 'ops@example.com');
    expect((await s.drive(gone.id)).result).toEqual({ done: true, status: 'succeeded' });
    expect(await s.a.store.getConfig(s.workloadId)).toBeNull();
    expect(s.onboarder().map((x) => [x.event.action, x.event.refusals, x.functionError])).toEqual([['preview', true, undefined], ['onboard', true, undefined], ['offboard', true, undefined]]);
  });
});

// The step fails at once because a refusal is no error AWS names transient: an invoke Lambda throttles is tried again.
describe('a router function\'s refusal against a throttled invoke, in an operation', () => {
  it('tries a throttled invoke of the onboarder again, never a refusal it answers', async () => {
    let throttled = 2;
    const answers: unknown[] = [];
    const invoke = functionInvoker(async (input) => {
      if (throttled-- > 0) throw Object.assign(new Error('Rate Exceeded.'), { name: 'TooManyRequestsException' });
      const event = JSON.parse(Buffer.from(input.Payload).toString()) as Json;
      const answer = event.action === 'status' ? { state: 'AWAKE', source: 'manager', rules: [] } : event.action === 'pause' ? { pause: {}, woken: [] }
        : { refused: { code: 'conflict', message: 'cannot offboard shop: it is ASLEEP, wake it first' } };
      answers.push(answer);
      return { Payload: new Uint8Array(Buffer.from(JSON.stringify(answer))) };
    });
    let now = T0;
    const records = createRecords({ dynamo: fakeDynamo(), table: 't', now: () => now });
    const eks = fakeEks([]);
    const engine = createEngine({
      records, routers: async () => [DEV_ROUTER],
      target: async () => ({ eks, installer: (options) => createInstaller(fakeInstallAccount().ports, options), kubeProxies: { ...fakeKubeAccount([], { now: () => now }).ports, eks }, invoke }),
      bundle: async () => { throw new Error('no install'); },
      settings: { env: 'dev', principals: [], routerSettings: { ipListsCatalog: '', ipListsBucket: '', checkSchedule: 'rate(5 minutes)', ipLists: '[]', noWakeRules: '[]', metrics: 'false', managerBus: '', commandRole: 'DmtCommandRole' } },
      start: async (op) => `arn:execution:${op.id}`, now: () => now, newId: () => 'op1', log: { info() {}, warn() {}, error() {} },
    });
    const op = await engine.create('offboard', { router: 'dmt-dev', account: ACCOUNT, region: REGION, workloadId: 'shop' }, 'ops@example.com');
    for (let i = 0; i < 50; i += 1) {
      const result = await engine.next(op.id);
      if (result.done) break;
      now += (result.waitSeconds ?? 0) * 1000;
    }
    const stored = (await records.getOperation(op.id))!;
    // The throttled invoke (the locate step's status) was tried again; the refusal ended the operation at its first answer.
    expect(stored.steps.find((x) => x.name === 'locate')).toMatchObject({ status: 'done', retries: 2, attempts: 3 });
    expect(stored.steps.find((x) => x.name === 'offboard')).toMatchObject({ status: 'failed', detail: 'cannot offboard shop: it is ASLEEP, wake it first', attempts: 1 });
    expect(stored.steps.find((x) => x.name === 'offboard')!.retries).toBeUndefined();
    expect(stored.error).toBe('offboard: cannot offboard shop: it is ASLEEP, wake it first');
  });
});
