// A Google Cloud router upgraded by the operations engine (router upgrade design 2026-12-06 §6.2): the router found and
// locked, its `upgrade` action sent once with the release's pin, `op: get` read every 10 s for up to 12 minutes, the
// step's detail the router's own step, then the router's record with the version (as the AWS upgrade writes it). The verdict
// the API shows is made again before the send; every end frees the router's lock.
import { describe, expect, it } from 'vitest';
import type { GooglePin, GooglePinFile } from '@dormeto/fleet';
import { createEngine } from '../src/engine.js';
import { createRecords, type InstalledRouter } from '../src/records.js';
import { routersOf } from '../src/routers.js';
import { fakeDynamo } from './dynamo-fake.js';

const T0 = Date.UTC(2026, 11, 6, 12, 0);
const PROJECT = 'dormeto-dev';
const REGION = 'europe-west2';
const CONTROLLER = 'https://dmtr-europe-west2-controller-abc123-nw.a.run.app';
const sha = (c: string) => `sha256:${c.repeat(64)}`;
const PIN: GooglePin = { version: '0.45.0', digests: { europe: sha('a'), us: sha('b'), asia: sha('c') }, access: 'acc-1' };
const INSTALLED: InstalledRouter = {
  name: 'dmtr-europe-west2', account: PROJECT, region: REGION, controller: CONTROLLER, onboarder: '', version: '0.44.0', build: 'b44', installedBy: 'cli', cloud: 'gcp',
  installedAt: '2026-12-01T10:00:00.000Z',
};
const INSTALL = `dormeto gcp routers install --project ${PROJECT} --region ${REGION} --version 0.45.0`;
const LOCK = `ROUTER#${PROJECT}#${REGION}`;
const refused = (code: string, message: string) => Object.assign(new Error(message), { code });
type Last = { state: string; step?: string; error?: string; version?: string };

// The router, as its actions answer (router gcp/src/actions.mjs, upgrade.mjs): `router` with its version and `upgrade`;
// `upgrade` taken (its upgrade then runs) unless `send` throws; `op: get` the last upgrade, which `gets` plays in order
// (its last entry stays; an Error is thrown, as a controller being replaced answers).
function setup({ pin = PIN as GooglePinFile, upgrade = { allowed: true, image: 'dormeto', access: 'acc-1' } as Record<string, unknown> | null, version = '0.44.0', routerVersion = '0.45.0',
  gets = [{ state: 'running', step: 'queued' }, { state: 'running', step: 'waker' }, { state: 'running', step: 'controller' }, { state: 'done', step: 'done' }] as (Last | Error)[],
  send = undefined as undefined | ((n: number) => void), registered = INSTALLED as InstalledRouter } = {}) {
  let now = T0;
  let ids = 0;
  const records = createRecords({ dynamo: fakeDynamo(), table: 't', now: () => now });
  const router = { version, build: 'b44', last: { state: 'none' } as Last };
  const calls: Record<string, unknown>[] = [];
  const waits: number[] = [];
  const queue = [...gets];
  const invoke = async (_router: unknown, payload: Record<string, unknown>) => {
    calls.push(payload);
    if (payload.action === 'router') return { router: { version: router.version, build: router.build }, ...(upgrade ? { upgrade: { ...upgrade, last: router.last } } : {}) };
    if (payload.action !== 'upgrade') throw new Error(`unexpected action: ${payload.action}`);
    if (payload.op === 'get') {
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (next instanceof Error) throw next;
      router.last = { version: PIN.version, ...next };
      // An upgrade that ended well runs the new image.
      if (next.state === 'done') Object.assign(router, { version: PIN.version, build: 'b45' });
      return { from: '0.44.0', by: 'ops@example.com', startedAt: T0, ...router.last };
    }
    send?.(calls.filter((c) => c.action === 'upgrade' && c.op !== 'get').length);
    router.last = { state: 'running', step: 'queued', version: String(payload.version) };
    return { operation: 'upgrade', state: 'running', version: payload.version, from: router.version };
  };
  const engine = createEngine({
    records, routers: () => routersOf([], records), googlePin: pin,
    target: async () => { throw new Error('no AWS account in a Google Cloud upgrade'); },
    bundle: async () => { throw new Error('no router bundle in a Google Cloud upgrade'); },
    google: { invoke, tags: {} as never },
    settings: { env: 'dev', routerVersion, principals: [], routerSettings: { checkSchedule: '', ipLists: '', ipListsCatalog: '', ipListsBucket: '', noWakeRules: '', metrics: '', managerBus: '', commandRole: '' } },
    start: async (op) => `arn:execution:${op.id}`,
    now: () => now, newId: () => `op${++ids}`, log: { info() {}, warn() {}, error() {} },
  });
  const create = async () => {
    await records.putRouter(registered);
    return engine.create('upgrade-router', { account: PROJECT, region: REGION, version: '0.45.0' }, 'ops@example.com');
  };
  async function drive(id: string) {
    for (let i = 0; i < 200; i += 1) {
      const r = await engine.next(id);
      if (r.done) return r;
      waits.push(r.waitSeconds ?? 0);
      now += (r.waitSeconds ?? 0) * 1000;
    }
    throw new Error('the operation never finished');
  }
  const sent = () => calls.filter((c) => c.action === 'upgrade' && c.op !== 'get');
  const read = () => calls.filter((c) => c.action === 'upgrade' && c.op === 'get');
  // The router's lock is free when another owner takes it.
  const lockFree = async () => {
    const free = await records.acquireLock(LOCK, 'another', 1000);
    if (free) await records.releaseLock(LOCK, 'another');
    return free;
  };
  const stepsOf = async (id: string) => (await records.getOperation(id))!.steps.map((x) => [x.name, x.status, x.detail]);
  return { engine, records, router, calls, waits, create, drive, sent, read, lockFree, stepsOf, elapsed: () => now - T0, advance: (ms: number) => { now += ms; } };
}

describe('upgrading a Google Cloud router', () => {
  it('finds and locks the router, sends the upgrade once with the release\'s pin, follows the router\'s steps every 10 s, and records the version', async () => {
    const s = setup();
    const op = await s.create();
    expect(op.target).toEqual({ account: PROJECT, region: REGION });
    expect(op.steps.map((x) => x.name)).toEqual(['find router', 'lock router', 'upgrade', 'verify router']);
    // Up to the send: the lock held, the action sent with the pin's digests and access digest, and who asked.
    await s.engine.next(op.id);
    await s.engine.next(op.id);
    expect(await s.engine.next(op.id)).toEqual({ done: false, waitSeconds: 10 });
    expect((await s.records.getOperation(op.id))!.holds.locks).toEqual([LOCK]);
    expect(await s.lockFree()).toBe(false);
    expect(s.sent()).toEqual([{ action: 'upgrade', version: '0.45.0', digests: PIN.digests, access: 'acc-1', by: 'ops@example.com' }]);
    expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'running', 'queued']);
    // The step's detail is the router's step.
    expect(await s.engine.next(op.id)).toEqual({ done: false, waitSeconds: 10 });
    expect(await s.engine.next(op.id)).toEqual({ done: false, waitSeconds: 10 });
    expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'running', 'waker']);

    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(await s.stepsOf(op.id)).toEqual([
      ['find router', 'done', 'router dmtr-europe-west2 0.44.0'], ['lock router', 'done', undefined], ['upgrade', 'done', 'router 0.45.0'], ['verify router', 'done', 'router 0.45.0 build b45'],
    ]);
    expect(s.sent()).toHaveLength(1);
    expect(s.read()).toEqual(Array(4).fill({ action: 'upgrade', op: 'get' }));
    // The router's record carries the version from now, as the AWS upgrade writes it: the views show it before the router's next report.
    expect(await s.records.getRouter(PROJECT, REGION)).toEqual({ ...INSTALLED, version: '0.45.0', build: 'b45', installedAt: new Date(T0 + s.elapsed()).toISOString() });
    expect((await s.records.getOperation(op.id))!.holds).toEqual({ locks: [], slots: [] });
    expect(await s.lockFree()).toBe(true);
  });

  it('gives up after 12 minutes of an upgrade that does not end, with the router\'s step, and frees the lock', async () => {
    const s = setup({ gets: [{ state: 'running', step: 'controller' }] });
    const op = await s.create();
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    const stored = (await s.records.getOperation(op.id))!;
    expect(stored.error).toBe(`upgrade: the router's upgrade has not ended after 12 minutes (controller): upgrade again once the router says how it ended, or ${INSTALL}`);
    expect(s.sent()).toHaveLength(1);
    // Read every 10 s from the send to the limit.
    expect(s.read()).toHaveLength(73);
    expect(s.waits.slice(2).every((w) => w === 10)).toBe(true);
    expect(s.elapsed()).toBeGreaterThan(12 * 60_000);
    expect(s.elapsed()).toBeLessThanOrEqual(12 * 60_000 + 20_000);
    expect(await s.lockFree()).toBe(true);
    expect((await s.records.getRouter(PROJECT, REGION))!.version).toBe('0.44.0');
  });

  it('fails with the router\'s error when its upgrade failed, the record as it was, the lock freed', async () => {
    const s = setup({ gets: [{ state: 'running', step: 'waker' }, { state: 'failed', step: 'waker', error: 'revision dmtr-europe-west2-waker-00012 did not start' }] });
    const op = await s.create();
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    expect((await s.records.getOperation(op.id))!.error).toBe('upgrade: revision dmtr-europe-west2-waker-00012 did not start');
    expect(await s.stepsOf(op.id)).toEqual([
      ['find router', 'done', 'router dmtr-europe-west2 0.44.0'], ['lock router', 'done', undefined], ['upgrade', 'failed', 'revision dmtr-europe-west2-waker-00012 did not start'], ['verify router', 'pending', undefined],
    ]);
    expect(await s.records.getRouter(PROJECT, REGION)).toEqual(INSTALLED);
    expect(await s.lockFree()).toBe(true);
  });

  it('goes on reading while the controller is replaced and does not answer', async () => {
    const s = setup({ gets: [{ state: 'running', step: 'controller' }, new Error('no answer within 10000 ms'), new Error('dmtr answered HTTP 503'), { state: 'running', step: 'health' }, { state: 'done', step: 'done' }] });
    const op = await s.create();
    for (let i = 0; i < 5; i += 1) await s.engine.next(op.id);
    expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'running', 'controller: no answer (no answer within 10000 ms)']);
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(s.sent()).toHaveLength(1);
    // A router that never answers again fails at the limit, with what it last said.
    const lost = setup({ gets: [{ state: 'running', step: 'controller' }, new Error('dmtr answered HTTP 503')] });
    const other = await lost.create();
    expect(await lost.drive(other.id)).toEqual({ done: true, status: 'failed' });
    expect((await lost.records.getOperation(other.id))!.error).toMatch(/^upgrade: the router's upgrade has not ended after 12 minutes \(controller: no answer \(dmtr answered HTTP 503\)\)/);
    expect(await lost.lockFree()).toBe(true);
  });

  it('refuses before the send what the router would refuse, with the reason and its sentence, and frees the lock', async () => {
    const cases: [Parameters<typeof setup>[0], string][] = [
      [{ upgrade: null }, `too-old: Routers before 0.45.0 are upgraded with the CLI: ${INSTALL}`],
      [{ upgrade: { allowed: false, image: 'own', access: 'acc-1' } }, `own-image: This router runs your own image: push router 0.45.0 to your registry and run dormeto gcp routers install --project ${PROJECT} --region ${REGION} --image <your image>`],
      [{ upgrade: { allowed: false, image: 'dormeto', access: 'acc-1' } }, `upgrade-not-granted: This router's project has not allowed upgrades from the manager: ${INSTALL} --with upgrades`],
      [{ upgrade: { allowed: true, image: 'dormeto', access: 'acc-0' } }, `access-change: Router 0.45.0 needs access this router does not have, and a CLI that installs router 0.45.0: ${INSTALL}`],
      // No release names the image, or another version's: no digest of another release is ever sent.
      [{ pin: { version: null } }, `no-release: A Google Cloud router is upgraded with the CLI: ${INSTALL}`],
      [{ pin: { ...PIN, version: '0.44.0' } }, `no-release: A Google Cloud router is upgraded with the CLI: ${INSTALL}`],
    ];
    for (const [options, error] of cases) {
      const s = setup(options);
      const op = await s.create();
      expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
      expect((await s.records.getOperation(op.id))!.error).toBe(`upgrade: ${error}`);
      expect([s.sent(), s.read()]).toEqual([[], []]);
      expect(await s.lockFree()).toBe(true);
      expect(await s.records.getRouter(PROJECT, REGION)).toEqual(INSTALLED);
    }
    // A router too old for the manager's calls is refused when found, with its command.
    const old = setup({ registered: { ...INSTALLED, version: '0.39.0' } });
    const op = await old.create();
    expect(await old.drive(op.id)).toEqual({ done: true, status: 'failed' });
    expect((await old.records.getOperation(op.id))!.error).toBe(`find router: router 0.39.0 can't report to the manager: ${INSTALL}`);
    expect(old.calls).toEqual([]);
  });

  it('fails with the router\'s words when the router refuses the request, and frees the lock', async () => {
    const refusals = [
      refused('conflict', 'this router runs 0.45.0: 0.45.0 is not newer'),
      refused('conflict', 'Dormeto\'s registry did not answer for router 0.45.0 (HTTP 503): ask again, or dormeto gcp routers install'),
      refused('conflict', 'this router\'s project has not allowed upgrades from the manager: dormeto gcp routers install --with upgrades'),
      refused('invalid', 'digests.europe is not router 0.45.0\'s in europe-docker.pkg.dev/dormeto-releases/router/router'),
      refused('unsupported', 'this router has no upgrade of itself'),
      new Error('dmtr answered HTTP 500'),
    ];
    for (const refusal of refusals) {
      // Its last upgrade is not one that runs.
      const s = setup({ send: () => { throw refusal; }, gets: [{ state: 'none' }] });
      const op = await s.create();
      expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
      expect((await s.records.getOperation(op.id))!.error).toBe(`upgrade: ${refusal.message}`);
      expect(s.sent()).toHaveLength(1);
      expect(await s.lockFree()).toBe(true);
      expect(await s.records.getRouter(PROJECT, REGION)).toEqual(INSTALLED);
    }
  });

  it('follows an upgrade that already runs when the router refuses the request for it', async () => {
    const s = setup({ send: () => { throw refused('conflict', 'an upgrade to 0.45.0 is running'); }, gets: [{ state: 'running', step: 'waker' }, { state: 'running', step: 'controller' }, { state: 'done', step: 'done' }] });
    const op = await s.create();
    for (let i = 0; i < 3; i += 1) await s.engine.next(op.id);
    expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'running', 'waker']);
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(s.sent()).toHaveLength(1);
    expect((await s.records.getRouter(PROJECT, REGION))!.version).toBe('0.45.0');
    expect(await s.lockFree()).toBe(true);
  });

  it('runs the step again after a crash: the request refused as running is followed, and an upgrade that ended meanwhile is the step\'s end', async () => {
    // The send was taken, the operation's record not written: the step starts over.
    const s = setup({ send: (n) => { if (n > 1) throw refused('conflict', 'an upgrade to 0.45.0 is running'); } });
    const op = await s.create();
    await s.engine.next(op.id);
    await s.engine.next(op.id);
    const before = (await s.records.getOperation(op.id))!;
    await s.engine.next(op.id);
    expect(s.sent()).toHaveLength(1);
    await s.records.putOperation(before);
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(s.sent()).toHaveLength(2);
    expect((await s.records.getRouter(PROJECT, REGION))!.version).toBe('0.45.0');
    expect(await s.lockFree()).toBe(true);

    // The same, the upgrade done before the step ran again: nothing is sent again, the record is written.
    const done = setup();
    const other = await done.create();
    await done.engine.next(other.id);
    await done.engine.next(other.id);
    const kept = (await done.records.getOperation(other.id))!;
    for (let i = 0; i < 5; i += 1) await done.engine.next(other.id);
    expect(done.router.version).toBe('0.45.0');
    await done.records.putRouter(INSTALLED);
    await done.records.putOperation(kept);
    expect(await done.drive(other.id)).toEqual({ done: true, status: 'succeeded' });
    expect(done.sent()).toHaveLength(1);
    expect((await done.stepsOf(other.id))[2]).toEqual(['upgrade', 'done', 'router 0.45.0']);
    expect(await done.records.getRouter(PROJECT, REGION)).toMatchObject({ version: '0.45.0', build: 'b45' });
    expect(await done.lockFree()).toBe(true);
  });

  it('frees the lock when the workflow fails outside the step', async () => {
    const s = setup({ gets: [{ state: 'running', step: 'waker' }] });
    const op = await s.create();
    for (let i = 0; i < 4; i += 1) await s.engine.next(op.id);
    expect(await s.lockFree()).toBe(false);
    await s.engine.fail(op.id, 'States.Timeout');
    expect((await s.records.getOperation(op.id))!.status).toBe('failed');
    expect(await s.lockFree()).toBe(true);
  });
});
