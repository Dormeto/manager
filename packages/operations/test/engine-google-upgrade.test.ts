// A Google Cloud router upgraded by the operations engine (router upgrade design 2026-12-06 §6.2): the router found and
// locked, its `upgrade` action sent once with the release's pin, `op: get` read every 10 s for up to 16 minutes, the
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
// A refusal as googleInvoker throws it: the router's code, and its reason when the router says one (router 0.45.0's `upgrade`).
const refused = (code: string, message: string, reason?: string) => Object.assign(new Error(message), { code, ...(reason ? { reason } : {}) });
type Last = { state: string; step?: string; error?: string; version?: string; startedAt?: number; from?: string; by?: string };

// The router, as its actions answer (router gcp/src/actions.mjs, upgrade.mjs): `router` with its version and `upgrade`
// (`routerFails`: that call throws); `upgrade` taken (its upgrade then runs, started now) unless `send` throws; `op: get`
// its last upgrade (`last` at first), which `gets` plays in order once a request was sent (its last entry stays; an Error
// is thrown, as a controller being replaced answers; `getFails`: that read throws). A router before the action
// (`upgrade: null`) refuses it.
function setup({ pin = PIN as GooglePinFile, upgrade = { allowed: true, image: 'dormeto', access: 'acc-1' } as Record<string, unknown> | null, version = '0.44.0', routerVersion = '0.45.0',
  gets = [{ state: 'running', step: 'queued' }, { state: 'running', step: 'waker' }, { state: 'running', step: 'controller' }, { state: 'done', step: 'done' }] as (Last | Error)[],
  send = undefined as undefined | ((n: number) => void), registered = INSTALLED as InstalledRouter, last = { state: 'none' } as Last, routerFails = (() => false) as (n: number) => boolean, getFails = (() => false) as (n: number) => boolean } = {}) {
  let now = T0;
  let ids = 0;
  const records = createRecords({ dynamo: fakeDynamo(), table: 't', now: () => now });
  const router = { version, build: 'b44', last };
  const calls: Record<string, unknown>[] = [];
  const waits: number[] = [];
  const queue = [...gets];
  const sends = () => calls.filter((c) => c.action === 'upgrade' && c.op !== 'get').length;
  const invoke = async (_router: unknown, payload: Record<string, unknown>) => {
    calls.push(payload);
    if (payload.action === 'router') {
      if (routerFails(calls.filter((c) => c.action === 'router').length)) throw new Error('no answer within 10000 ms');
      return { router: { version: router.version, build: router.build }, ...(upgrade ? { upgrade: { ...upgrade, last: router.last } } : {}) };
    }
    if (payload.action !== 'upgrade') throw new Error(`unexpected action: ${payload.action}`);
    if (!upgrade) throw refused('unsupported', 'unknown action: upgrade');
    if (payload.op === 'get') {
      if (getFails(calls.filter((c) => c.action === 'upgrade' && c.op === 'get').length)) throw new Error('no answer within 10000 ms');
      if (!sends()) return router.last;
      const next = queue.length > 1 ? queue.shift()! : queue[0]!;
      if (next instanceof Error) throw next;
      router.last = { version: PIN.version, from: '0.44.0', by: 'ops@example.com', startedAt: router.last.startedAt ?? now, ...next };
      // An upgrade that ended well runs the new image.
      if (next.state === 'done' && router.last.version === PIN.version) Object.assign(router, { version: PIN.version, build: 'b45' });
      return router.last;
    }
    send?.(sends());
    router.last = { state: 'running', step: 'queued', version: String(payload.version), startedAt: now };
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
    // Read once before the request (no upgrade runs), then until it is done.
    expect(s.read()).toEqual(Array(5).fill({ action: 'upgrade', op: 'get' }));
    expect(s.calls.slice(0, 3)).toEqual([{ action: 'upgrade', op: 'get' }, { action: 'router' }, expect.objectContaining({ action: 'upgrade', version: '0.45.0' })]);
    // The router's record carries the version from now, as the AWS upgrade writes it: the views show it before the router's next report.
    expect(await s.records.getRouter(PROJECT, REGION)).toEqual({ ...INSTALLED, version: '0.45.0', build: 'b45', installedAt: new Date(T0 + s.elapsed()).toISOString() });
    expect((await s.records.getOperation(op.id))!.holds).toEqual({ locks: [], slots: [] });
    expect(await s.lockFree()).toBe(true);
  });

  it('gives up after 16 minutes of an upgrade that does not end (the router ends one itself after 15), with the router\'s step, and frees the lock', async () => {
    const s = setup({ gets: [{ state: 'running', step: 'controller' }] });
    const op = await s.create();
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    const stored = (await s.records.getOperation(op.id))!;
    expect(stored.error).toBe(`upgrade: the router's upgrade has not ended after 16 minutes (controller): upgrade again once the router says how it ended, or ${INSTALL}`);
    expect(s.sent()).toHaveLength(1);
    // Read every 10 s from the send to the limit.
    expect(s.read()).toHaveLength(1 + 97);
    expect(s.waits.slice(2).every((w) => w === 10)).toBe(true);
    expect(s.elapsed()).toBeGreaterThan(16 * 60_000);
    expect(s.elapsed()).toBeLessThanOrEqual(16 * 60_000 + 20_000);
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
    // The version as it was, and the mark of an upgrade that did not end well.
    expect(await s.records.getRouter(PROJECT, REGION)).toEqual({ ...INSTALLED, upgradeUnfinished: '0.45.0' });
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
    expect((await lost.records.getOperation(other.id))!.error).toMatch(/^upgrade: the router's upgrade has not ended after 16 minutes \(controller: no answer \(dmtr answered HTTP 503\)\)/);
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
      expect(s.sent()).toEqual([]);
      // Decided by the manager's release alone: the router is not called.
      if (error.startsWith('no-release')) expect(s.calls).toEqual([]);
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

  it('names the reason before the router\'s words when the refusal says one, without reading the router\'s upgrade again', async () => {
    const refusals: [string, string, string][] = [
      ['conflict', 'not-newer', 'this router runs 0.45.0: 0.45.0 is not newer'],
      ['conflict', 'registry-unreadable', 'Dormeto\'s registry did not answer for router 0.45.0 (HTTP 503): ask again, or dormeto gcp routers install'],
      ['conflict', 'access-change', 'router 0.45.0 needs access this router does not have: dormeto gcp routers install'],
      ['invalid', 'bad-request', 'digests.europe is not router 0.45.0\'s in europe-docker.pkg.dev/dormeto-releases/router/router'],
    ];
    for (const [code, reason, message] of refusals) {
      // Even were its last upgrade read as running: the reason decides, and only upgrade-running is followed.
      const s = setup({ send: () => { throw refused(code, message, reason); }, gets: [{ state: 'running', step: 'waker' }] });
      const op = await s.create();
      expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
      expect((await s.records.getOperation(op.id))!.error).toBe(`upgrade: ${reason}: ${message}`);
      expect(s.sent()).toHaveLength(1);
      // Read once, before the request.
      expect(s.read()).toHaveLength(1);
      expect(await s.lockFree()).toBe(true);
      expect(await s.records.getRouter(PROJECT, REGION)).toEqual(INSTALLED);
    }
  });

  it('follows the upgrade that runs when the refusal\'s reason is upgrade-running and the router\'s upgrade confirms it; unconfirmed, the step fails with the reason', async () => {
    const running = () => { throw refused('conflict', 'an upgrade to 0.45.0 is running', 'upgrade-running'); };
    const s = setup({ send: running, gets: [{ state: 'running', step: 'waker' }, { state: 'running', step: 'controller' }, { state: 'done', step: 'done' }] });
    const op = await s.create();
    for (let i = 0; i < 3; i += 1) await s.engine.next(op.id);
    expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'running', 'waker']);
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(s.sent()).toHaveLength(1);
    expect((await s.records.getRouter(PROJECT, REGION))!.version).toBe('0.45.0');
    // Another version's, one that ended meanwhile, or a read that fails: not this operation's to follow.
    const unconfirmed: Parameters<typeof setup>[0][] = [
      { gets: [{ state: 'running', step: 'waker', version: '0.44.9' }] }, { gets: [{ state: 'failed', step: 'waker', version: '0.44.9', error: 'old' }] }, { getFails: (n) => n === 2 },
    ];
    for (const options of unconfirmed) {
      const other = setup({ ...options, send: () => { throw refused('conflict', 'another upgrade has just started', 'upgrade-running'); } });
      const next = await other.create();
      expect(await other.drive(next.id)).toEqual({ done: true, status: 'failed' });
      expect((await other.records.getOperation(next.id))!.error).toBe('upgrade: upgrade-running: another upgrade has just started');
      expect(other.read()).toHaveLength(2);
      expect(await other.lockFree()).toBe(true);
      expect(await other.records.getRouter(PROJECT, REGION)).toEqual(INSTALLED);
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

  it('runs the step again after a crash: the upgrade that runs is followed without a second request, and one that ended meanwhile is the step\'s end', async () => {
    // The send was taken, the operation's record not written: the step starts over, and reads the router's upgrade first.
    const s = setup();
    const op = await s.create();
    await s.engine.next(op.id);
    await s.engine.next(op.id);
    const before = (await s.records.getOperation(op.id))!;
    await s.engine.next(op.id);
    expect(s.sent()).toHaveLength(1);
    await s.records.putOperation(before);
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(s.sent()).toHaveLength(1);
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

  it('fails when the router does not answer before the request, nothing sent, the lock freed', async () => {
    const s = setup({ routerFails: () => true });
    const op = await s.create();
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    expect((await s.records.getOperation(op.id))!.error).toBe('upgrade: no answer within 10000 ms');
    expect(s.sent()).toEqual([]);
    expect(await s.lockFree()).toBe(true);
    expect(await s.records.getRouter(PROJECT, REGION)).toEqual(INSTALLED);
  });

  it('follows, on a step run again, the upgrade that runs before anything else: a router that does not answer its details then does not fail it', async () => {
    // The request was taken, the operation's record not written; the controller is being replaced.
    const s = setup({ routerFails: (n) => n === 2, gets: [{ state: 'running', step: 'controller' }, { state: 'running', step: 'health' }, { state: 'done', step: 'done' }] });
    const op = await s.create();
    await s.engine.next(op.id);
    await s.engine.next(op.id);
    const before = (await s.records.getOperation(op.id))!;
    await s.engine.next(op.id);
    await s.records.putOperation(before);
    expect(await s.engine.next(op.id)).toEqual({ done: false, waitSeconds: 10 });
    expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'running', 'controller']);
    // Followed from its state alone: no `router` call, no second request.
    expect(s.calls.filter((c) => c.action === 'router')).toHaveLength(1);
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(s.sent()).toHaveLength(1);
    expect((await s.records.getRouter(PROJECT, REGION))!.version).toBe('0.45.0');
  });

  it('does not send a second request over a failure of its own: a step run again fails with the router\'s error', async () => {
    const s = setup({ gets: [{ state: 'failed', step: 'waker', error: 'revision dmtr-europe-west2-waker-00012 did not start' }] });
    const op = await s.create();
    await s.engine.next(op.id);
    await s.engine.next(op.id);
    const before = (await s.records.getOperation(op.id))!;
    s.advance(1000);
    await s.engine.next(op.id);
    await s.records.putOperation(before);
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    expect((await s.records.getOperation(op.id))!.error).toBe('upgrade: revision dmtr-europe-west2-waker-00012 did not start');
    expect(s.sent()).toHaveLength(1);
    expect(await s.lockFree()).toBe(true);
    // The version as it was, and the mark of an upgrade that did not end well.
    expect(await s.records.getRouter(PROJECT, REGION)).toEqual({ ...INSTALLED, upgradeUnfinished: '0.45.0' });
  });

  it('asks again over a failure from before the operation, and finishes an upgrade the router left unfinished at the release\'s version', async () => {
    // An earlier operation's upgrade failed, the router rolled back: this one asks again.
    const earlier = setup({ last: { state: 'failed', version: '0.45.0', step: 'waker', error: 'revision did not start', startedAt: T0 - 3_600_000 } });
    const first = await earlier.create();
    expect(await earlier.drive(first.id)).toEqual({ done: true, status: 'succeeded' });
    expect(earlier.sent()).toHaveLength(1);
    // The controller swapped, the work gave up before the install record: the router runs the release and reads its upgrade
    // failed. Not "already at the release": the request is sent, and the router finishes it.
    const lost = setup({
      version: '0.45.0', upgrade: { allowed: true, image: 'dormeto', access: 'acc-1', recorded: '0.44.0' },
      last: { state: 'failed', version: '0.45.0', step: 'health', error: 'the upgrade did not end: ask again', startedAt: T0 - 3_600_000 }, gets: [{ state: 'running', step: 'record' }, { state: 'done', step: 'done' }],
    });
    const op = await lost.create();
    expect(await lost.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(lost.sent()).toEqual([{ action: 'upgrade', version: '0.45.0', digests: PIN.digests, access: 'acc-1', by: 'ops@example.com' }]);
    expect((await lost.stepsOf(op.id))[2]).toEqual(['upgrade', 'done', 'router 0.45.0']);
    expect((await lost.records.getRouter(PROJECT, REGION))!.version).toBe('0.45.0');
  });

  it('ends only on done for the release\'s version: the controller answering it during the health or the record is followed, as is another version\'s end', async () => {
    // A step run again while the new controller answers and the work is at `record`: followed, not "already at the release".
    const s = setup({ gets: [{ state: 'running', step: 'health' }, { state: 'running', step: 'record' }, { state: 'done', step: 'done' }] });
    const op = await s.create();
    await s.engine.next(op.id);
    await s.engine.next(op.id);
    const before = (await s.records.getOperation(op.id))!;
    await s.engine.next(op.id);
    s.router.version = '0.45.0';
    await s.records.putOperation(before);
    expect(await s.engine.next(op.id)).toEqual({ done: false, waitSeconds: 10 });
    expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'running', 'health']);
    expect((await s.records.getRouter(PROJECT, REGION))!.version).toBe('0.44.0');
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
    expect(s.sent()).toHaveLength(1);

    // What the router says of another version (an older upgrade's end, read before its own is written) ends nothing.
    const other = setup({ gets: [{ state: 'done', step: 'done', version: '0.44.1' }, { state: 'failed', step: 'waker', version: '0.44.1', error: 'old' }, { state: 'running', step: 'waker' }, { state: 'done', step: 'done' }] });
    const next = await other.create();
    for (let i = 0; i < 5; i += 1) expect(await other.engine.next(next.id)).toMatchObject({ done: false });
    expect((await other.records.getRouter(PROJECT, REGION))!.version).toBe('0.44.0');
    expect(await other.drive(next.id)).toEqual({ done: true, status: 'succeeded' });
    expect(other.read()).toHaveLength(1 + 4);
  });

  it('does not follow an upgrade to another version: the router\'s refusal fails the step', async () => {
    const s = setup({ send: () => { throw refused('conflict', 'an upgrade to 0.44.9 is running'); }, gets: [{ state: 'running', step: 'waker', version: '0.44.9' }] });
    const op = await s.create();
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    expect((await s.records.getOperation(op.id))!.error).toBe('upgrade: an upgrade to 0.44.9 is running');
    expect(await s.lockFree()).toBe(true);
  });

  it('ends done, nothing sent, for a router the CLI upgraded to the release meanwhile', async () => {
    for (const last of [{ state: 'none' }, { state: 'done', version: '0.45.0', step: 'done' }, { state: 'done', version: '0.44.0', step: 'done' }, { state: 'failed', version: '0.44.0', error: 'old' }]) {
      const s = setup({ version: '0.45.0', last });
      const op = await s.create();
      expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
      expect(s.sent()).toEqual([]);
      expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'done', 'router 0.45.0']);
      expect((await s.records.getRouter(PROJECT, REGION))!.version).toBe('0.45.0');
    }
    // A failed upgrade to the release, then the CLI's install of it: the install record names the release (or the router
    // does not say which version it names), so nothing is left to finish and nothing is sent.
    for (const recorded of [{ recorded: '0.45.0' }, {}]) {
      const s = setup({
        version: '0.45.0', upgrade: { allowed: true, image: 'dormeto', access: 'acc-1', ...recorded }, registered: { ...INSTALLED, upgradeUnfinished: '0.45.0' },
        last: { state: 'failed', version: '0.45.0', step: 'health', error: 'the upgrade did not end: ask again', startedAt: T0 - 3_600_000 },
      });
      const op = await s.create();
      expect(await s.drive(op.id)).toEqual({ done: true, status: 'succeeded' });
      expect(s.sent()).toEqual([]);
      expect((await s.stepsOf(op.id))[2]).toEqual(['upgrade', 'done', 'router 0.45.0']);
      expect(await s.records.getRouter(PROJECT, REGION)).not.toHaveProperty('upgradeUnfinished');
    }
  });

  it('fails at verify router when the upgraded router does not answer then: the upgrade step is done, the record carries the version, the lock is freed', async () => {
    // The step's own reads: before the request (1), after done for the build (2); the verification's is the third.
    const s = setup({ routerFails: (n) => n === 3 });
    const op = await s.create();
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    expect((await s.records.getOperation(op.id))!.error).toBe('verify router: no answer within 10000 ms');
    expect((await s.stepsOf(op.id)).slice(2)).toEqual([['upgrade', 'done', 'router 0.45.0'], ['verify router', 'failed', 'no answer within 10000 ms']]);
    expect(await s.records.getRouter(PROJECT, REGION)).toMatchObject({ version: '0.45.0', build: 'b45' });
    expect(await s.lockFree()).toBe(true);
  });

  it('does not send a second request over its own failure read from the router\'s details, when the read of its upgrade failed', async () => {
    const s = setup({ gets: [{ state: 'failed', step: 'controller', error: 'revision dmtr-europe-west2-controller-00031 did not start' }], getFails: (n) => n === 3 });
    const op = await s.create();
    await s.engine.next(op.id);
    await s.engine.next(op.id);
    const before = (await s.records.getOperation(op.id))!;
    s.advance(1000);
    // The request taken; its upgrade fails (read once by the step, whose record is then lost).
    await s.engine.next(op.id);
    await s.engine.next(op.id).catch(() => {});
    await s.records.putOperation(before);
    await s.records.putRouter(INSTALLED);
    // Run again: the read of the upgrade fails, the router's details say it failed since the operation began.
    expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
    expect((await s.records.getOperation(op.id))!.error).toBe('upgrade: revision dmtr-europe-west2-controller-00031 did not start');
    expect(s.sent()).toHaveLength(1);
    expect(await s.lockFree()).toBe(true);
  });

  it('marks the router\'s record when its upgrade to the release ends failed or does not end, so the views ask it; an upgrade that ends done clears the mark', async () => {
    // Failed, as the router says.
    const failed = setup({ gets: [{ state: 'failed', step: 'health', error: 'the controller answers version 0.44.0, not 0.45.0' }] });
    const one = await failed.create();
    expect(await failed.drive(one.id)).toEqual({ done: true, status: 'failed' });
    expect(await failed.records.getRouter(PROJECT, REGION)).toEqual({ ...INSTALLED, upgradeUnfinished: '0.45.0' });
    // Not ended at the limit.
    const late = setup({ gets: [{ state: 'running', step: 'health' }] });
    const two = await late.create();
    expect(await late.drive(two.id)).toEqual({ done: true, status: 'failed' });
    expect(await late.records.getRouter(PROJECT, REGION)).toEqual({ ...INSTALLED, upgradeUnfinished: '0.45.0' });
    // Its own failure found at a run again.
    const again = setup({ gets: [{ state: 'failed', step: 'waker', error: 'revision did not start' }] });
    const three = await again.create();
    await again.engine.next(three.id);
    await again.engine.next(three.id);
    const before = (await again.records.getOperation(three.id))!;
    await again.engine.next(three.id);
    await again.records.putOperation(before);
    expect(await again.drive(three.id)).toEqual({ done: true, status: 'failed' });
    expect((await again.records.getRouter(PROJECT, REGION))!.upgradeUnfinished).toBe('0.45.0');
    // Done: the mark of an earlier failure goes, with the version written.
    const done = setup({ registered: { ...INSTALLED, upgradeUnfinished: '0.45.0' } });
    const four = await done.create();
    expect(await done.drive(four.id)).toEqual({ done: true, status: 'succeeded' });
    expect(await done.records.getRouter(PROJECT, REGION)).toMatchObject({ version: '0.45.0' });
    expect(await done.records.getRouter(PROJECT, REGION)).not.toHaveProperty('upgradeUnfinished');
    // As for a router found at the release already.
    const current = setup({ version: '0.45.0', registered: { ...INSTALLED, upgradeUnfinished: '0.45.0' } });
    const five = await current.create();
    expect(await current.drive(five.id)).toEqual({ done: true, status: 'succeeded' });
    expect(await current.records.getRouter(PROJECT, REGION)).not.toHaveProperty('upgradeUnfinished');
    // A refusal before the request, or of the request, marks nothing: nothing ran.
    for (const options of [{ upgrade: { allowed: false, image: 'dormeto', access: 'acc-1' } }, { send: () => { throw refused('conflict', 'this router runs 0.45.0: 0.45.0 is not newer'); }, gets: [{ state: 'none' }] }]) {
      const s = setup(options);
      const op = await s.create();
      expect(await s.drive(op.id)).toEqual({ done: true, status: 'failed' });
      expect(await s.records.getRouter(PROJECT, REGION)).toEqual(INSTALLED);
    }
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
