// A forced offboarding on AWS (router README, "A forced offboarding", router 0.46.0): an offboard operation whose input has
// `force: true` does not wake a workload that is down. Its `pause` and `wait awake` steps are skipped, its `offboard` step
// sends `force: true`, and what the router answers of the backends left down is kept on the operation, `result` (`left`,
// `notGivenBack`, `fallbacks`: Google Cloud's field names), and said by the step's detail. A workload awake at the locate is
// offboarded as without force. What the router refuses even so fails the step in its words; a router from before answers
// "wake it first", which the step says as the upgrade it needs. Without force, a wake that does not come says force exists.
//
// The router's own onboarder (lambda/src/lib/onboarding.mjs over its test account) answers behind a Lambda-shaped invoke, as in
// onboarder-refusals.test.ts. Skipped without the router's checkout, or with one from before the forced offboarding.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Candidate, DiscoveryStore } from '@dormeto/discovery';
import { FORCE_AND_FALLBACKS_ROUTER } from '@dormeto/fleet/clouds';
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
const forces = existsSync(ONBOARDING) && existsSync(ACCOUNT_FAKE) && existsSync(resolve(ROUTER, 'src/lib/forced-offboard.mjs')) && readFileSync(ONBOARDING, 'utf8').includes('event?.refusals !== true');

type Json = Record<string, any>;
interface RouterOnboarding { createOnboarding(deps: Json): { act(event: Json): Promise<Json>; onboard(input: Json): Promise<Json> } }
interface RouterAccount { fakeAccount(): Json; WAKER_ARN: string; LB: string }
const router = (forces ? { ...await import(/* @vite-ignore */ ONBOARDING), ...await import(/* @vite-ignore */ ACCOUNT_FAKE) } : null) as (RouterOnboarding & RouterAccount) | null;

const T0 = Date.UTC(2026, 11, 7, 12, 0);
const ACCOUNT = '111122223333';
const REGION = 'eu-west-1';
const DEV_ROUTER: RouterRef = {
  name: 'dmt-dev', account: ACCOUNT, region: REGION, controller: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dmt-dev-controller`,
  onboarder: `arn:aws:lambda:${REGION}:${ACCOUNT}:function:dmt-dev-onboarder`, source: 'terraform',
};
const INSTANCE = { kind: 'instance', id: 'i-0aaa' };
const DATABASE = { kind: 'rds-instance', id: 'shop-db' };
const STOPPED = ['instance i-0aaa is stopped: start it', 'RDS instance shop-db is stopped: start it'];
const DONE = 'restore rules, waker target group, untag backends, workload configuration';
const TOO_OLD = `router dmt-dev is older than ${FORCE_AND_FALLBACKS_ROUTER}: upgrade it to offboard with force`;
// What a failed offboarding ends with when the router shows the workload paused for it: the router's own pause, which also
// holds the scheduled wakes (`keepAsleep`), or the one the operation's pause step asked, which does not.
const PAUSED = '; the workload stays paused (reason offboarding): never napped until it is resumed or offboarded again';
const PAUSED_ASLEEP = '; the workload stays paused (reason offboarding): never napped and its scheduled wakes held until it is resumed or offboarded again';

// A customer's shop, an instance behind a target group with a companion database, onboarded by the manager, then left as
// `run` says (asleep, with what its nap recorded). `old`: a router from before the forced offboarding, which never reads `force`.
// `lost`: how many of the onboarder's offboard answers are lost on the way back (Lambda's ServiceUnavailableException once the
// function has run), which the engine tries again.
async function setup({ run = {} as Json, old = false, lost = 0 } = {}) {
  const r = router!;
  const a = r.fakeAccount();
  const tg: string = a.customer.targetGroup('shop-app', { targets: [{ Id: 'i-0aaa' }] });
  a.customer.instance('i-0aaa', { tags: { Name: 'shop' } });
  a.customer.database('rds-instance', 'shop-db');
  const rule: string = a.customer.rule(10, tg, { host: 'shop.example.com' });
  let now = T0;
  const logs: [string, Json][] = [];
  const onboarding = r.createOnboarding({
    elbv2: a.elbv2, ec2: a.ec2, autoscaling: a.autoscaling, ecs: a.ecs, rds: a.rds, lambda: a.lambda, store: a.store,
    router: { name: 'dmt-dev', wakerFunctionName: 'dmt-dev-waker', wakerFunctionArn: r.WAKER_ARN },
    now: () => now, sleep: async () => {}, log: { info: (event: string, data: Json) => { logs.push([event, data]); }, warn: (event: string, data: Json) => { logs.push([event, data]); }, error() {} },
  });
  await onboarding.onboard({ workloadId: 'shop', targetGroupArn: tg, databases: [DATABASE], by: 'ops' });
  a.items.set('shop/RUN', { state: 'ASLEEP', version: 3, holders: 0, wakeCount: 1, napBackends: JSON.stringify([INSTANCE, DATABASE]), ...run });
  // The controller, as far as the offboarding reads it: the run's state, its backends as the router reads them then, its pause
  // as the router shows it (lib/pauses.mjs's shownPause), and a pause that is written and wakes nothing here.
  const faults = { statusAfterOffboard: false };
  const controller = (event: Json): Json => {
    if (event.action === 'status' && faults.statusAfterOffboard && asked.some((x) => x.event.action === 'offboard')) throw new Error('Task timed out after 30.00 seconds');
    const state = a.items.get('shop/RUN')?.state;
    const up = state === 'AWAKE' ? 'running' : 'stopped';
    const pause = a.items.get('shop/PAUSE');
    switch (event.action) {
      case 'status':
        // As the controller answers a workload it no longer has.
        if (!a.items.has('shop/CFG')) throw new Error(`no workload ${event.workloadId}`);
        return {
          state, name: 'Shop', source: 'manager', route: 'waker', issues: [], targetGroupArn: tg, rules: [{ arn: rule }], settings: { wakeTimeoutSeconds: 300 },
          backends: [{ ...INSTANCE, status: up }, { ...DATABASE, status: up, companion: true }],
          pauses: pause ? [{ scope: 'workload', by: pause.by, at: new Date(pause.at).toISOString(), reason: pause.reason, until: null, keepAsleep: pause.keepAsleep === true }] : [],
        };
      case 'pause':
        a.items.set('shop/PAUSE', { by: event.by, at: now, reason: event.reason, keepAsleep: event.keepAsleep === true });
        return { pause: {}, woken: [] };
      default: throw new Error(`unknown action: ${event.action}`);
    }
  };
  const asked: { fn: string; event: Json; answer: Json }[] = [];
  const bytes = (value: unknown) => new Uint8Array(Buffer.from(JSON.stringify(value)));
  const invoke = functionInvoker(async (input) => {
    const fn = input.FunctionName.split(':').at(-1)!;
    const event = JSON.parse(Buffer.from(input.Payload).toString()) as Json;
    const { force: _force, ...unforced } = event;
    let answer: Json;
    try {
      answer = fn.endsWith('-onboarder') ? await onboarding.act(old ? unforced : event) : controller(event);
      asked.push({ fn, event, answer });
    } catch (err) {
      const failure = { errorType: (err as Error).name, errorMessage: (err as Error).message };
      asked.push({ fn, event, answer: failure });
      return { Payload: bytes(failure), FunctionError: 'Unhandled' };
    }
    if (fn.endsWith('-onboarder') && event.action === 'offboard' && lost-- > 0) throw Object.assign(new Error('Service Unavailable'), { name: 'ServiceUnavailableException' });
    return { Payload: bytes(answer) };
  });
  const records = createRecords({ dynamo: fakeDynamo(), table: 't', now: () => now });
  const candidate: Json = { id: tg, account: ACCOUNT, region: REGION, targetGroup: 'shop-app', targetGroupArn: tg, loadBalancer: 'shop', loadBalancerArn: r.LB, eligibility: 'managed', workloadId: 'shop', status: 'managed', history: [] };
  const discovery = {
    getCandidate: async (id: string) => (id === tg ? candidate : null) as Candidate | null,
    listCandidates: async () => [candidate] as unknown as Candidate[],
    replaceCandidates: async (after: Json[]) => { for (const c of after) if (c.id === tg) Object.assign(candidate, c, c.workloadId === undefined ? { workloadId: undefined } : {}); },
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
  async function offboard(input: Json = { force: true }) {
    const { id } = await engine.create('offboard', { router: 'dmt-dev', account: ACCOUNT, region: REGION, workloadId: 'shop', ...input }, 'ops@example.com');
    for (let i = 0; i < 200; i += 1) {
      const result = await engine.next(id);
      if (result.done) return { result, op: (await records.getOperation(id))! };
      now += (result.waitSeconds ?? 0) * 1000;
    }
    throw new Error('the operation never finished');
  }
  const actions = () => asked.map((x) => `${x.fn.split('-').at(-1)} ${x.event.action}`);
  const onboarder = () => asked.filter((x) => x.fn.endsWith('-onboarder'));
  const steps = (op: { steps: { name: string; status: string; detail?: string }[] }) => op.steps.map((x) => [x.name, x.status, x.detail]);
  return { a, tg, asked, actions, onboarder, offboard, steps, candidate, logs, faults };
}

describe.skipIf(!router)('a forced offboarding on AWS', () => {
  it('does not wake an asleep workload: no pause, no wait, the onboarder asked with force, and what it left down kept on the operation and said by the step', async () => {
    const s = await setup();
    const { result, op } = await s.offboard();
    expect(result).toEqual({ done: true, status: 'succeeded' });
    expect(s.steps(op)).toEqual([
      ['locate', 'done', 'Shop ASLEEP'], ['slot', 'done', undefined], ['lock load balancer', 'done', undefined],
      ['pause', 'skipped', 'forced: it is ASLEEP and is not woken'], ['wait awake', 'skipped', 'forced: it is ASLEEP and is not woken'],
      ['offboard', 'done', `${DONE}; left down: ${STOPPED.join('; ')}`], ['candidate', 'done', undefined],
    ]);
    expect(s.actions()).toEqual(['controller status', 'onboarder offboard']);
    expect(s.asked.at(-1)!.event).toEqual({ action: 'offboard', workloadId: 'shop', by: 'ops@example.com', force: true, refusals: true });
    // The router's log line names what it left, as the operation says when its answer is lost.
    expect(s.logs.find(([event]) => event === 'Offboarded')![1]).toMatchObject({ force: true, left: ['instance i-0aaa', 'RDS instance shop-db'] });
    expect(op.result).toEqual({ left: [INSTANCE, DATABASE], notGivenBack: STOPPED });
    // The router no longer has it, and its candidate can be onboarded again.
    expect([...s.a.items.keys()]).toEqual([]);
    expect([s.candidate.eligibility, s.candidate.workloadId]).toEqual(['eligible', undefined]);
    expect(op.holds).toEqual({ locks: [], slots: [] });
  });

  it('a failed workload too, with the instances still on a fallback type, and a nap that recorded nothing said as the router says it', async () => {
    const failed = await setup({ run: { state: 'FAILED', failedAt: T0 - 60_000, napBackends: JSON.stringify([INSTANCE]), instanceTypes: JSON.stringify({ 'i-0aaa': { from: 't3.medium', to: 't3a.medium' } }) } });
    const first = await failed.offboard();
    expect(first.op.status).toBe('succeeded');
    expect(first.op.result).toEqual({ left: [INSTANCE], notGivenBack: [STOPPED[0]], fallbacks: [{ instance: 'i-0aaa', from: 't3.medium', to: 't3a.medium' }] });
    expect(first.op.steps.find((x) => x.name === 'offboard')!.detail).toBe(`${DONE}; left down: ${STOPPED[0]}; on a fallback type: i-0aaa on t3a.medium, its own is t3.medium`);
    expect(first.op.steps.find((x) => x.name === 'pause')!.detail).toBe('forced: it is FAILED and is not woken');

    const unrecorded = await setup({ run: { napBackends: undefined } });
    const second = await unrecorded.offboard();
    const sentence = 'what the nap of shop stopped is not recorded: see which of its backends and databases run, and at which size';
    expect(second.op.result).toEqual({ left: [], notGivenBack: [sentence] });
    expect(second.op.steps.find((x) => x.name === 'offboard')!.detail).toBe(`${DONE}; left down: ${sentence}`);
  });

  it('an awake workload is offboarded as without force: paused, and nothing left down', async () => {
    const s = await setup({ run: { state: 'AWAKE', napBackends: undefined } });
    const { op } = await s.offboard();
    expect(s.steps(op).slice(3, 6)).toEqual([['pause', 'done', undefined], ['wait awake', 'done', undefined], ['offboard', 'done', DONE]]);
    expect(s.actions()).toEqual(['controller status', 'controller pause', 'controller status', 'onboarder offboard']);
    expect(s.onboarder().at(-1)!.event.force).toBe(true);
    expect('result' in op).toBe(false);
  });

  it('a wake or a nap in flight is refused even so: the offboard step fails with the router\'s words, once, and nothing is kept', async () => {
    for (const state of ['WAKING', 'NAPPING']) {
      const s = await setup({ run: { state } });
      const { result, op } = await s.offboard();
      const words = `cannot offboard shop: it is ${state}, try again once it is done`;
      // The router paused it before it refused: the failure says so, since nothing else in the manager does.
      expect([result.status, op.error], state).toEqual(['failed', `offboard: ${words}${PAUSED_ASLEEP}`]);
      expect(op.steps.find((x) => x.name === 'offboard'), state).toMatchObject({ status: 'failed', detail: `${words}${PAUSED_ASLEEP}`, attempts: 1 });
      expect(s.onboarder().at(-1)!.answer, state).toEqual({ refused: { code: 'conflict', message: words } });
      expect(s.actions().slice(-2), state).toEqual(['onboarder offboard', 'controller status']);
      expect(['result' in op, s.a.items.has('shop/CFG'), s.candidate.eligibility], state).toEqual([false, true, 'managed']);
    }
  });

  // A wake a request starts while the instrumentation goes: the router leaves the offboarding incomplete, a function error for every
  // caller, never a refusal. The step fails with its words whole and is not tried again (the answer of a second call would be
  // another one); asked again once the workload is awake, the offboarding finishes.
  it('a wake that starts while it is offboarded fails the step once, in the router\'s words whole; offboarded again once awake, it finishes', async () => {
    const s = await setup();
    const remove = s.a.elbv2.deleteTargetGroup;
    s.a.elbv2.deleteTargetGroup = async (input: unknown) => {
      s.a.items.get('shop/RUN').state = 'WAKING';
      return remove(input);
    };
    const { result, op } = await s.offboard();
    const words = 'offboard of shop incomplete: workload configuration: kept, it is WAKING: a wake started while it was offboarded; done already: restore rules, waker target group, untag backends; '
      + 'offboard it again once it is done, which finishes it';
    expect([result.status, op.error]).toEqual(['failed', `offboard: ${words}${PAUSED_ASLEEP}`]);
    const step = op.steps.find((x) => x.name === 'offboard')!;
    expect([step.status, step.detail, step.attempts, step.retries]).toEqual(['failed', `${words}${PAUSED_ASLEEP}`, 1, undefined]);
    expect(s.actions().filter((x) => x === 'onboarder offboard')).toHaveLength(1);
    expect(s.onboarder().at(-1)!.answer).toMatchObject({ errorMessage: words });
    expect(['result' in op, s.a.items.has('shop/CFG'), s.candidate.eligibility, op.holds]).toEqual([false, true, 'managed', { locks: [], slots: [] }]);
    // The wake ended: the same request again finds it awake, pauses it and finishes what is left.
    s.a.elbv2.deleteTargetGroup = remove;
    s.a.items.get('shop/RUN').state = 'AWAKE';
    const again = await s.offboard();
    expect([again.result.status, again.op.steps.find((x) => x.name === 'pause')!.status, 'result' in again.op]).toEqual(['succeeded', 'done', false]);
    expect([[...s.a.items.keys()], s.candidate.eligibility]).toEqual([[], 'eligible']);
  });

  // The step can run again once the router has offboarded: the workflow's retry of the function, an invoke error after the
  // function ran, an operation that could not be saved. The router then answers that nothing was left to do, and names nothing.
  it('an answer lost after the router offboarded: the step, tried again, does not look as if nothing was left down', async () => {
    const s = await setup({ lost: 1 });
    const { result, op } = await s.offboard();
    const sentence = 'router dmt-dev had already offboarded shop when this step asked (an earlier attempt of this step whose answer was lost, or someone else since the locate), '
      + 'so what it left down was not answered again: the router\'s log line Offboarded names it; at the locate it was ASLEEP, its backends: instance i-0aaa (stopped), RDS instance shop-db (stopped)';
    expect(result).toEqual({ done: true, status: 'succeeded' });
    expect(s.onboarder().map((x) => [x.event.action, 'left' in x.answer, (x.answer.steps as Json[]).some((step) => step.status === 'done')])).toEqual([['offboard', true, true], ['offboard', false, false]]);
    expect(op.result).toEqual({ notGivenBack: [sentence] });
    expect(op.steps.find((x) => x.name === 'offboard')).toMatchObject({ status: 'done', detail: sentence, retries: 1 });
    expect(s.logs.find(([event]) => event === 'Offboarded')![1]).toMatchObject({ left: ['instance i-0aaa', 'RDS instance shop-db'] });
    expect(s.candidate.eligibility).toBe('eligible');
  });

  it('a workload a wake brought up between the locate and the offboard has nothing left down, and no such sentence', async () => {
    const s = await setup();
    const read = s.a.store.getConfig;
    // The wake ends just as the router is asked (its configuration is its first read).
    s.a.store.getConfig = async (id: string) => {
      s.a.items.get('shop/RUN').state = 'AWAKE';
      return read(id);
    };
    const { op } = await s.offboard();
    expect([op.status, 'result' in op, op.steps.find((x) => x.name === 'offboard')!.detail]).toEqual(['succeeded', false, DONE]);
  });

  it('a failure with no pause to read says nothing of one: the onboarder failed before it paused, or the status cannot be read', async () => {
    // The onboarder fails at its first read, before its pause: the status is read, and shows none.
    const s = await setup();
    s.a.store.getConfig = async () => { throw Object.assign(new Error('User is not authorized to perform: dynamodb:GetItem'), { name: 'AccessDeniedException' }); };
    const { op } = await s.offboard();
    expect(op.error).toBe('offboard: User is not authorized to perform: dynamodb:GetItem');
    expect(s.actions().slice(-2)).toEqual(['onboarder offboard', 'controller status']);
    // A status that cannot be read after the failure changes nothing of it: the router's words, alone.
    const unread = await setup({ run: { state: 'WAKING' } });
    unread.faults.statusAfterOffboard = true;
    const failed = await unread.offboard();
    expect(failed.op.error).toBe('offboard: cannot offboard shop: it is WAKING, try again once it is done');
    expect(failed.op.steps.find((x) => x.name === 'offboard')).toMatchObject({ status: 'failed', detail: 'cannot offboard shop: it is WAKING, try again once it is done', attempts: 1 });
  });

  it('a router from before the forced offboarding answers "wake it first": the step names the upgrade it needs', async () => {
    const s = await setup({ old: true });
    const { op } = await s.offboard();
    expect(s.onboarder().at(-1)!.answer).toEqual({ refused: { code: 'conflict', message: 'cannot offboard shop: it is ASLEEP, wake it first' } });
    expect(op.error).toBe(`offboard: ${TOO_OLD}${PAUSED_ASLEEP}`);
    expect(op.steps.find((x) => x.name === 'offboard')!.detail).toBe(`${TOO_OLD}${PAUSED_ASLEEP}`);
    expect(s.a.items.has('shop/CFG')).toBe(true);
  });

  it('only the boolean true forces: an operation without it wakes first and sends no force', async () => {
    for (const input of [{}, { force: false }, { force: 'true' }]) {
      const s = await setup({ run: { state: 'AWAKE', napBackends: undefined } });
      const { op } = await s.offboard(input);
      expect(op.status).toBe('succeeded');
      expect(s.asked.at(-1)!.event).toEqual({ action: 'offboard', workloadId: 'shop', by: 'ops@example.com', refusals: true });
    }
  });

  it('without force, a workload that does not wake fails the wait with what to do: fix it, or offboard with force', async () => {
    const s = await setup({ run: { state: 'FAILED' } });
    const { op } = await s.offboard({});
    expect(s.actions().slice(0, 3)).toEqual(['controller status', 'controller pause', 'controller status']);
    expect(s.actions()).not.toContain('onboarder offboard');
    // The pause its own step asked stays: said in the same words, without the wakes it does not hold.
    expect(op.error).toBe(`wait awake: still FAILED after the wake timeout; fix that and try again, or offboard with force, which leaves its backends down${PAUSED}`);
  });
});
