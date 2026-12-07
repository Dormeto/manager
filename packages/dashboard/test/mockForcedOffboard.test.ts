// The demo's forced offboarding (the API's `force: true` on an offboard operation): a workload that is down is not woken, its
// operation skips the wake and says what stays down, in the step's detail and in the operation's result, as the API does.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockApi } from '../src/mock';
import type { Operation, RouterInfo, WorkloadSummary } from '../src/types';

type Refusal = { status: number; message: string; body: { error: string } };
const post = (body: Record<string, unknown>) => mockApi('/operations', { method: 'POST', body: JSON.stringify(body) }).catch((e: unknown) => e) as Promise<{ operation: Operation } & Refusal>;
const read = (id: string) => mockApi(`/operations/${id}`) as Promise<Operation>;
const later = (ms: number) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(Date.now() + ms); };
const fleet = async () => {
  const { routers } = await mockApi('/routers') as { routers: RouterInfo[] };
  const { workloads } = await mockApi('/workloads') as { workloads: (WorkloadSummary & { source?: string })[] };
  const current = new Set(routers.filter((r) => r.cloud === 'aws' && !r.version?.startsWith('0.31.')).map((r) => r.name));
  const aws = workloads.filter((w) => w.cloud === 'aws' && w.kind !== 'standalone');
  return { routers, workloads, current, aws };
};
const stepsOf = (op: Operation) => Object.fromEntries(op.steps.map((x) => [x.name, x.status]));

describe('the demo\'s forced offboarding', () => {
  afterEach(() => vi.useRealTimers());

  it('refuses a force that is not true or false, and one on an AWS router from before it, as the API does', async () => {
    const { aws, current } = await fleet();
    const w = aws.find((x) => current.has(x.router))!;
    expect(await post({ type: 'offboard', router: w.router, workloadId: w.workloadId, force: 'yes' })).toMatchObject({ status: 400, message: 'force: must be true or false' });
    const old = aws.find((x) => !current.has(x.router))!;
    expect(old, 'a workload on the demo\'s AWS router of an earlier version').toBeTruthy();
    expect(await post({ type: 'offboard', router: old.router, workloadId: old.workloadId, force: true })).toMatchObject({ status: 409, message: `router ${old.router} is older than 0.46.0: upgrade it to offboard with force` });
  });

  it('does not wake an asleep AWS workload: the wake skipped, the backends left down named by the step and in the operation\'s result once it is done', async () => {
    const { aws, current } = await fleet();
    const w = aws.find((x) => current.has(x.router) && x.state === 'ASLEEP' && x.backends?.includes('instance'))!;
    expect(w, 'an asleep AWS workload on an instance').toBeTruthy();
    const { operation } = await post({ type: 'offboard', router: w.router, workloadId: w.workloadId, force: true });
    expect(operation.input).toMatchObject({ workloadId: w.workloadId, force: true });
    expect('result' in operation).toBe(false);
    // Not woken while its operation runs.
    later(3_000);
    expect((await mockApi(`/workloads/${w.router}/${w.workloadId}`) as { state: string }).state).toBe('ASLEEP');
    later(5 * 60_000);
    const done = await read(operation.id);
    expect(done.status).toBe('succeeded');
    expect(stepsOf(done)).toMatchObject({ pause: 'skipped', 'wait awake': 'skipped', offboard: 'done', candidate: 'done' });
    expect(done.steps.find((x) => x.name === 'pause')!.detail).toBe('forced: it is ASLEEP and is not woken');
    const sentences = done.result!.notGivenBack!;
    expect(done.result!.left!.map((b) => b.kind)).toContain('instance');
    expect(sentences).toHaveLength(done.result!.left!.length);
    expect(sentences.find((x) => x.startsWith('instance i-0'))).toMatch(/^instance i-0[0-9a-f]+ is stopped: start it$/);
    expect(done.steps.find((x) => x.name === 'offboard')!.detail).toBe(`restore rules, waker target group, untag backends, workload configuration; left down: ${sentences.join('; ')}`);
    expect(((await mockApi('/workloads')) as { workloads: WorkloadSummary[] }).workloads.map((x) => x.workloadId)).not.toContain(w.workloadId);
  });

  it('fails on an AWS workload that is waking, in the router\'s words: it stays, paused for the offboarding, and nothing is said left down', async () => {
    const { aws, current } = await fleet();
    const w = aws.find((x) => current.has(x.router) && x.state === 'ASLEEP')!;
    await mockApi(`/workloads/${w.router}/${w.workloadId}/wake`, { method: 'POST' });
    const { operation } = await post({ type: 'offboard', router: w.router, workloadId: w.workloadId, force: true });
    later(20_000);
    const done = await read(operation.id);
    // The router paused it before it refused: the failure says so, as the engine does, and the workload shows that pause.
    const words = `cannot offboard ${w.workloadId}: it is WAKING, try again once it is done; the workload stays paused (reason offboarding): never napped and its scheduled wakes held until it is resumed or offboarded again`;
    expect([done.status, done.error, done.steps.find((x) => x.name === 'offboard')]).toEqual(['failed', `offboard: ${words}`, expect.objectContaining({ status: 'failed', detail: words })]);
    expect('result' in done).toBe(false);
    expect((await mockApi(`/workloads/${w.router}/${w.workloadId}`) as { pauses: { scope: string; reason: string; keepAsleep: boolean }[] }).pauses).toEqual([expect.objectContaining({ scope: 'workload', reason: 'offboarding', keepAsleep: true })]);
    expect(((await mockApi('/workloads')) as { workloads: WorkloadSummary[] }).workloads.map((x) => x.workloadId)).toContain(w.workloadId);
  });

  it('offboards an awake workload as without force: woken steps done, nothing left down', async () => {
    const { aws, current } = await fleet();
    const w = aws.find((x) => current.has(x.router) && x.state === 'AWAKE')!;
    const { operation } = await post({ type: 'offboard', router: w.router, workloadId: w.workloadId, force: true });
    later(5 * 60_000);
    const done = await read(operation.id);
    expect(stepsOf(done)).toMatchObject({ pause: 'done', 'wait awake': 'done', offboard: 'done' });
    expect(['result' in done, done.steps.find((x) => x.name === 'offboard')!.detail]).toEqual([false, undefined]);
  });

  it('on Google Cloud too: the VM and its database left down, named as the workload\'s status names its backends', async () => {
    const { workloads } = await fleet();
    const vm = workloads.find((x) => x.workloadId === 'vm-demo')!;
    expect(vm.state).toBe('ASLEEP');
    const { operation } = await post({ type: 'offboard', router: vm.router, workloadId: 'vm-demo', force: true });
    // What it left is the operation's from its offboard step on, as the engine keeps it: before the operation has ended, and so
    // when a later step then fails.
    const left = { left: [{ kind: 'instance', id: 'vm-demo', location: 'europe-west2-a' }, { kind: 'cloudsql-instance', id: 'orders-db' }] };
    let during: Operation | undefined;
    // A step takes 0.9 s at least and two follow the offboard: a look every 1.2 s falls between its end and the operation's.
    for (let i = 0; i < 14 && !during; i += 1) {
      later(1_200);
      const op = await read(operation.id);
      if (stepsOf(op).offboard === 'done' && op.status === 'running') during = op;
      else expect('result' in op, `before its offboard step ended (${stepsOf(op).offboard})`).toBe(false);
    }
    expect(during?.result).toEqual(left);
    later(5 * 60_000);
    const done = await read(operation.id);
    expect(stepsOf(done)).toMatchObject({ pause: 'skipped', 'wait awake': 'skipped', offboard: 'done', untag: 'done', candidate: 'done' });
    expect(done.result).toEqual(left);
    expect(done.steps.find((x) => x.name === 'offboard')!.detail).toBe('restore URL map, waker backend service, workload configuration; left down: VM europe-west2-a/vm-demo, Cloud SQL instance orders-db');
  }, 20_000);
});
