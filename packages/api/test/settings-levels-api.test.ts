// Settings at scale (vision design §8): the organization's defaults and types in settings.json, a router's and a workload's
// through the router, what a level reaches, who may, the audit, and a router before 0.37.0.
import { describe, expect, it } from 'vitest';
import type { InstalledRouter } from '@dormeto/operations';
import { createApi, type ApiEvent, type AuditEntry, type Invoke } from '../src/api.js';

const NOW = Date.UTC(2026, 10, 3, 12, 0);
const MANAGER = '121014831971';
const ROUTERS = [{ name: 'dmt-dev', region: 'eu-west-1', controller: 'dmt-dev-controller', account: MANAGER }];
// A Google Cloud router as the registry holds it (the API lists it as dmtr-<project>-<region>).
const GCP = 'dmtr-dormeto-dev-europe-west2';
const GCP_INSTALLED: InstalledRouter = {
  name: 'dmtr-europe-west2', account: 'dormeto-dev', region: 'europe-west2', controller: 'https://dmtr-europe-west2-controller-abc-nw.a.run.app', onboarder: '',
  version: '0.40.0', build: '', installedBy: 'cli', cloud: 'gcp', installedAt: new Date(NOW).toISOString(),
};
const API_TYPE = { name: 'api', tags: { kind: 'api' }, settings: { idleMinutes: 30 } };
const SUMMARIES = [
  { account: MANAGER, region: 'eu-west-1', router: 'dmt-dev', workloadId: 'a', type: 'api', settingsFrom: { idleMinutes: 'router', waitSeconds: 'workload' } },
  { account: MANAGER, region: 'eu-west-1', router: 'dmt-dev', workloadId: 'b', type: 'ecs', settingsFrom: { idleMinutes: 'workload', waitSeconds: 'default' } },
  { account: MANAGER, region: 'eu-west-1', router: 'other', workloadId: 'c', type: 'api', settingsFrom: { idleMinutes: 'default' } },
];

function setup(opts: { invoke?: Invoke; doc?: Record<string, unknown> | null; google?: boolean } = {}) {
  const audit: AuditEntry[] = [];
  const calls: Record<string, unknown>[] = [];
  const store = { doc: opts.doc ?? null, writes: [] as Record<string, unknown>[] };
  const api = createApi({
    routers: ROUTERS, now: () => NOW, newId: () => 'id-1', version: '0.22.0', managerAccount: MANAGER,
    audit: { write: async (e) => { audit.push(e); }, list: async () => audit },
    async invoke(router, payload, options) {
      calls.push(payload);
      if (opts.invoke) return opts.invoke(router, payload, options);
      if (payload.action === 'settings') return { level: payload.workloadId ? 'workload' : 'router', settings: payload.settings };
      return null;
    },
    globalSettings: { read: async () => store.doc, write: async (d: Record<string, unknown>) => { store.writes.push(d); store.doc = d; } },
    fleet: { listRouters: async () => [], listWorkloads: async () => SUMMARIES as never, getWorkload: async () => null },
    ...(opts.google ? { operations: { installedRouters: async () => [GCP_INSTALLED], create: async () => { throw new Error('no operation'); }, list: async () => [], get: async () => null } } : {}),
  });
  return { api, audit, calls, store };
}
const event = (method: string, path: string, groups: string, body?: unknown): ApiEvent => {
  const [rawPath, query] = path.split('?');
  return {
    rawPath: rawPath!, ...(query ? { queryStringParameters: Object.fromEntries(new URLSearchParams(query)) } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    requestContext: { http: { method }, authorizer: { jwt: { claims: { email: `${groups || 'none'}@example.com`, sub: 'u-1', 'cognito:groups': `[${groups}]` } } } },
  };
};
const json = (res: { body?: string }) => JSON.parse(res.body ?? 'null');

describe('the organization\'s defaults in /api/settings/workloads', () => {
  it('reads the valid keys of what the file holds, none when it holds none', async () => {
    const s = setup({ doc: { workloads: { hibernate: false, defaults: { idleMinutes: 30, waitSeconds: 'x' } } } });
    expect(json(await s.api(event('GET', '/api/settings/workloads', 'dmt-viewer'))).defaults).toEqual({ idleMinutes: 30 });
    expect(json(await setup().api(event('GET', '/api/settings/workloads', 'dmt-viewer'))).defaults).toEqual({});
  });

  it('merges what is sent with what the file holds, null removing a key or them all, the rest of the file kept; audited before and after', async () => {
    const s = setup({ doc: { workloads: { hibernate: false, joinMinutes: 30, defaults: { idleMinutes: 30, wakeMode: 'browser' } }, waitingPage: { mode: 'template' } } });
    const res = await s.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { defaults: { idleMinutes: null, waitSeconds: 20 } }));
    expect([res.statusCode, json(res).defaults]).toEqual([200, { wakeMode: 'browser', waitSeconds: 20 }]);
    expect(s.store.doc).toMatchObject({ workloads: { hibernate: false, joinMinutes: 30, defaults: { wakeMode: 'browser', waitSeconds: 20 } }, waitingPage: { mode: 'template' } });
    expect(s.audit.at(-1)).toMatchObject({ action: 'settings', target: 'workloads', result: 'defaults idleMinutes 30 → default, waitSeconds default → 20' });
    await s.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { defaults: null }));
    expect((s.store.doc!.workloads as Record<string, unknown>).defaults).toBeUndefined();
    expect((s.store.doc!.workloads as Record<string, unknown>).hibernate).toBe(false);
  });

  it('refuses defaults the router would refuse, nothing written, and anyone but an administrator', async () => {
    const s = setup();
    const bad = await s.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { defaults: { idleMinutes: 4, wakeMode: 'never' } }));
    expect([bad.statusCode, json(bad).message]).toEqual([400, 'idleMinutes: must be a whole number from 5 to 1440; wakeMode: must be any or browser']);
    expect((await s.api(event('PUT', '/api/settings/workloads', 'dmt-operator', { defaults: { idleMinutes: 30 } }))).statusCode).toBe(403);
    expect(s.store.writes).toEqual([]);
  });
});

describe('/api/settings/types', () => {
  it('reads the built-in names and the valid types, to every role', async () => {
    const s = setup({ doc: { workloads: { types: [API_TYPE, { name: 'Bad' }] } } });
    const res = json(await s.api(event('GET', '/api/settings/types', '')));
    expect([res.types, res.builtIn]).toEqual([[API_TYPE], ['instance', 'asg', 'ecs', 'k8s', 'databases']]);
  });

  it('replaces them, audited; an empty list removes the key; refused types answer 400, nothing written; administrators only', async () => {
    const s = setup({ doc: { workloads: { hibernate: false } } });
    const res = await s.api(event('PUT', '/api/settings/types', 'dmt-admin', { types: [API_TYPE] }));
    expect([res.statusCode, json(res).types]).toEqual([200, [API_TYPE]]);
    expect(s.store.doc).toMatchObject({ workloads: { hibernate: false, types: [API_TYPE] }, updatedBy: 'dmt-admin@example.com' });
    expect(s.audit.at(-1)).toMatchObject({ action: 'types', target: 'organization', result: 'api added' });
    // Each change said, with the values before and after (review, 2026-11-04).
    await s.api(event('PUT', '/api/settings/types', 'dmt-admin', { types: [{ ...API_TYPE, settings: { idleMinutes: 5 } }, { name: 'web', tags: { team: 'shop' }, settings: {} }] }));
    expect(s.audit.at(-1)!.result).toBe('api: idleMinutes 30 → 5; web added');
    await s.api(event('PUT', '/api/settings/types', 'dmt-admin', { types: [API_TYPE] }));
    expect(s.audit.at(-1)!.result).toBe('api: idleMinutes 5 → 30; web removed');
    await s.api(event('PUT', '/api/settings/types', 'dmt-admin', { types: [] }));
    expect((s.store.doc!.workloads as Record<string, unknown>).types).toBeUndefined();
    const bad = await s.api(event('PUT', '/api/settings/types', 'dmt-admin', { types: [{ name: 'ecs', tags: { kind: 'x' } }] }));
    expect([bad.statusCode, json(bad).message]).toEqual([400, 'type ecs: a built-in type has no tags']);
    expect((await s.api(event('PUT', '/api/settings/types', 'dmt-operator', { types: [] }))).statusCode).toBe(403);
    expect(s.store.writes).toHaveLength(4);
  });
});

describe('/api/settings/reach', () => {
  it('counts, per setting, the workloads of the scope whose value comes from the level or below', async () => {
    const s = setup();
    expect(json(await s.api(event('GET', '/api/settings/reach?level=organization', 'dmt-admin')))).toEqual({
      workloads: 3, keys: { idleMinutes: 1, waitSeconds: 1, drainSeconds: 0, wakeTimeoutSeconds: 0, maxHolders: 0, failedRetrySeconds: 0, wakeMode: 0 },
    });
    expect(json(await s.api(event('GET', '/api/settings/reach?level=router&name=dmt-dev', 'dmt-admin'))).keys).toMatchObject({ idleMinutes: 1, waitSeconds: 1 });
    expect(json(await s.api(event('GET', '/api/settings/reach?level=type&name=api', 'dmt-admin')))).toMatchObject({ workloads: 2, keys: { idleMinutes: 2, waitSeconds: 0 } });
    expect((await s.api(event('GET', '/api/settings/reach?level=workload', 'dmt-admin'))).statusCode).toBe(400);
    expect((await s.api(event('GET', '/api/settings/reach?level=router', 'dmt-admin'))).statusCode).toBe(400);
    expect((await s.api(event('GET', '/api/settings/reach?level=organization', 'dmt-operator'))).statusCode).toBe(403);
  });
});

describe('a router\'s and a workload\'s defaults through the router', () => {
  const OLD: Invoke = async (_r, payload) => (payload.action === 'settings' ? { problems: [`settings: unknown setting ${Object.keys(payload.settings as object)[0]}`] } : null);

  it('a router takes its defaults, checked first; a router before 0.37.0 says to upgrade it', async () => {
    const s = setup();
    const res = await s.api(event('PUT', '/api/routers/dmt-dev/settings', 'dmt-admin', { defaults: { idleMinutes: 30 } }));
    expect(res.statusCode).toBe(200);
    expect(s.calls.at(-1)).toEqual({ action: 'settings', settings: { defaults: { idleMinutes: 30 } }, by: 'dmt-admin@example.com', refusals: undefined });
    expect(s.audit.at(-1)).toMatchObject({ action: 'router-settings', target: 'dmt-dev', result: 'defaults idleMinutes 30' });
    expect((await s.api(event('PUT', '/api/routers/dmt-dev/settings', 'dmt-admin', { defaults: { idleMinutes: 2 } }))).statusCode).toBe(400);
    const old = await setup({ invoke: OLD }).api(event('PUT', '/api/routers/dmt-dev/settings', 'dmt-admin', { defaults: { idleMinutes: 30 } }));
    expect([old.statusCode, json(old).message]).toEqual([409, 'upgrade the router to 0.37.0']);
  });

  it('a workload takes its settings and type, operators may; joinMinutes and unknown keys refused; a router before 0.37.0 says to upgrade it', async () => {
    const s = setup();
    const res = await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { idleMinutes: 45, type: 'api', noWakeRules: null }));
    expect(res.statusCode).toBe(200);
    expect(s.calls.at(-1)).toMatchObject({ action: 'settings', workloadId: 'shop', settings: { idleMinutes: 45, type: 'api', noWakeRules: null } });
    expect(s.audit.at(-1)).toMatchObject({ action: 'workload-settings', target: 'dmt-dev/shop', result: 'idleMinutes 45, type api, noWakeRules inherit' });
    expect((await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-viewer', { idleMinutes: 45 }))).statusCode).toBe(403);
    for (const body of [{ joinMinutes: 30 }, { idleMinutes: 2 }, { defaults: {} }, {}]) {
      expect((await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', body))).statusCode, JSON.stringify(body)).toBe(400);
    }
    // Hibernate alone, as before.
    expect((await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { hibernate: false }))).statusCode).toBe(200);
    const old = await setup({ invoke: OLD }).api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { idleMinutes: 45 }));
    expect([old.statusCode, json(old).message]).toEqual([409, 'upgrade the router to 0.37.0']);
  });

  // The router's own range (router gcp/src/levels.mjs): one controller request lasts at most 1800 s.
  it('checks a Google Cloud router\'s and workload\'s wake timeout from 60 to 1700 s, as the router does, nothing sent', async () => {
    const s = setup({ google: true });
    for (const [path, body] of [[`/api/routers/${GCP}/settings`, { defaults: { wakeTimeoutSeconds: 1800 } }], [`/api/workloads/${GCP}/vm-demo/settings`, { wakeTimeoutSeconds: 1800 }]] as const) {
      const res = await s.api(event('PUT', path, 'dmt-admin', body));
      expect([res.statusCode, json(res)]).toEqual([400, { error: 'bad_request', message: 'wakeTimeoutSeconds: must be a whole number from 60 to 1700' }]);
    }
    expect(s.calls).toEqual([]);
    expect((await s.api(event('PUT', `/api/workloads/${GCP}/vm-demo/settings`, 'dmt-admin', { wakeTimeoutSeconds: 1700 }))).statusCode).toBe(200);
    // AWS's router keeps AWS's range.
    expect((await s.api(event('PUT', '/api/routers/dmt-dev/settings', 'dmt-admin', { defaults: { wakeTimeoutSeconds: 1800 } }))).statusCode).toBe(200);
  });

  it('leaves the hold, the drain and the holders of a Google Cloud router to the router, which answers why they are 0 there', async () => {
    const fixed = 'waitSeconds is 0 on Google Cloud: the waker holds no request, it answers the waiting page at once and the page waits for the wake';
    const s = setup({ google: true, invoke: async (_r, payload) => (payload.action === 'settings' ? { problems: [fixed] } : null) });
    const res = await s.api(event('PUT', `/api/workloads/${GCP}/vm-demo/settings`, 'dmt-admin', { waitSeconds: 500 }));
    expect([res.statusCode, json(res).message]).toEqual([400, fixed]);
    expect(s.calls.at(-1)).toMatchObject({ action: 'settings', workloadId: 'vm-demo', settings: { waitSeconds: 500 } });
  });
});

// A workload's fallback types after its onboarding (router 0.46.0: its `settings` action takes `fallbackInstanceTypes` on both
// clouds). The route is the one of its other settings; the name and the check are its onboarding's (operations-api.test.ts
// compares the two routes' words); the router's problems, its refusal of a Terraform workload and a router that does not know
// the setting are answered as its other settings' are.
describe('a workload\'s fallback types through its settings', () => {
  const ANSWER = (payload: Record<string, unknown>) => ({
    level: 'workload', settings: payload.settings, hibernation: { hibernate: false, from: 'fallback-types', workload: null, router: null, manager: null }, resolved: { idleMinutes: 15 },
  });
  const answering: Invoke = async (_r, payload) => (payload.action === 'settings' ? ANSWER(payload) : null);

  it('sends an AWS workload\'s list to its router as it is, alone or with its other settings, operators may; the router\'s answer is the route\'s; audited by its types', async () => {
    const s = setup({ invoke: answering });
    const res = await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { fallbackInstanceTypes: ['t3a.medium', 'm5.large'] }));
    expect([res.statusCode, json(res)]).toEqual([200, ANSWER({ settings: { fallbackInstanceTypes: ['t3a.medium', 'm5.large'] } })]);
    expect(s.calls.at(-1)).toEqual({ action: 'settings', workloadId: 'shop', settings: { fallbackInstanceTypes: ['t3a.medium', 'm5.large'] }, by: 'dmt-operator@example.com' });
    expect(s.audit.at(-1)).toMatchObject({ action: 'workload-settings', target: 'dmt-dev/shop', result: 'fallbackInstanceTypes t3a.medium, m5.large' });
    // An empty list removes them; beside other settings in one call, each sent.
    const more = await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { hibernate: true, idleMinutes: 45, fallbackInstanceTypes: [] }));
    expect(more.statusCode).toBe(200);
    expect(s.calls.at(-1)).toMatchObject({ action: 'settings', workloadId: 'shop', settings: { hibernate: true, idleMinutes: 45, fallbackInstanceTypes: [] } });
    expect(s.audit.at(-1)).toMatchObject({ result: 'hibernate on, idleMinutes 45, fallbackInstanceTypes none' });
    expect((await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-viewer', { fallbackInstanceTypes: [] }))).statusCode).toBe(403);
  });

  it('sends a Google Cloud workload\'s machine types the same way', async () => {
    const s = setup({ google: true, invoke: answering });
    const res = await s.api(event('PUT', `/api/workloads/${GCP}/vm-demo/settings`, 'dmt-operator', { fallbackInstanceTypes: ['e2-standard-2', 'e2-medium'] }));
    expect([res.statusCode, json(res).settings]).toEqual([200, { fallbackInstanceTypes: ['e2-standard-2', 'e2-medium'] }]);
    expect(s.calls.at(-1)).toMatchObject({ action: 'settings', workloadId: 'vm-demo', settings: { fallbackInstanceTypes: ['e2-standard-2', 'e2-medium'] }, by: 'dmt-operator@example.com' });
    expect(s.audit.at(-1)).toMatchObject({ target: `${GCP}/vm-demo`, result: 'fallbackInstanceTypes e2-standard-2, e2-medium' });
  });

  it('refuses a list that is not one of at most 5 types of its cloud before any call, null too, with its other settings\' problems', async () => {
    const s = setup({ google: true });
    const aws = 'settings: fallbackInstanceTypes: must be a list of at most 5 EC2 instance types, such as t3a.medium';
    for (const value of [null, 't3a.medium', ['t3a.medium', 'not a type'], ['e2-medium'], ['a1.b', 'a2.b', 'a3.b', 'a4.b', 'a5.b', 'a6.b']]) {
      const res = await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { fallbackInstanceTypes: value }));
      expect([res.statusCode, json(res)], JSON.stringify(value)).toEqual([400, { error: 'bad_request', message: aws }]);
    }
    const field = 'settings: fallbackInstanceTypes';
    for (const [value, message] of [
      [null, `${field}: must be a list of at most 5 machine types, such as e2-medium`], ['e2-medium', `${field}: must be a list of at most 5 machine types, such as e2-medium`],
      [['t3a.medium'], `${field}: "t3a.medium" is not a machine type name`], [['e2-medium', 'e2-medium'], `${field}: e2-medium is named twice`],
    ] as const) {
      const res = await s.api(event('PUT', `/api/workloads/${GCP}/vm-demo/settings`, 'dmt-operator', { fallbackInstanceTypes: value }));
      expect([res.statusCode, json(res)], JSON.stringify(value)).toEqual([400, { error: 'bad_request', message }]);
    }
    const both = await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { idleMinutes: 2, fallbackInstanceTypes: 'x' }));
    expect([both.statusCode, json(both).message]).toEqual([400, `idleMinutes: must be a whole number from 5 to 1440; ${aws}`]);
    expect(s.calls).toEqual([]);
  });

  it('answers the router\'s problems as a 400, each named (Google Cloud\'s checks of the workload\'s VMs), and audits them', async () => {
    const problems = [
      'fallback machine type e2-medium does not exist in zone europe-west2-b, where VM vm-a is: name a type of that zone',
      'fallback machine types are for VMs of unmanaged instance groups: a managed group\'s machine type is its template\'s',
    ];
    const s = setup({ google: true, invoke: async (_r, payload) => (payload.action === 'settings' ? { problems } : null) });
    const res = await s.api(event('PUT', `/api/workloads/${GCP}/vm-demo/settings`, 'dmt-operator', { fallbackInstanceTypes: ['e2-medium'] }));
    expect([res.statusCode, json(res)]).toEqual([400, { error: 'bad_request', message: problems.join('; ') }]);
    expect(s.audit.at(-1)).toMatchObject({ action: 'workload-settings', result: `error: ${problems.join('; ')}` });
  });

  it('answers a Terraform workload\'s refusal as a 409 in the router\'s words, which name the module\'s variable', async () => {
    const message = 'workload shop was written by Terraform: set fallback_instance_types in its workload module';
    const { RouterError } = await import('../src/api.js');
    const s = setup({ invoke: async () => { throw new RouterError(message, 'conflict'); } });
    const res = await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { fallbackInstanceTypes: ['t3a.medium'] }));
    expect([res.statusCode, json(res)]).toEqual([409, { error: 'conflict', message }]);
  });

  it('says a router that does not know the setting is too old for it, on both clouds, before any other setting it does not know', async () => {
    const old: Invoke = async (_r, payload) => (payload.action === 'settings' ? { problems: Object.keys(payload.settings as object).map((key) => `settings: unknown setting ${key}`) } : null);
    const s = setup({ google: true, invoke: old });
    for (const [router, id] of [['dmt-dev', 'shop'], [GCP, 'vm-demo']] as const) {
      const res = await s.api(event('PUT', `/api/workloads/${router}/${id}/settings`, 'dmt-operator', { fallbackInstanceTypes: [] }));
      expect([res.statusCode, json(res)]).toEqual([409, { error: 'conflict', message: `router ${router} is older than 0.46.0: upgrade it to change a workload's fallback types` }]);
    }
    const both = await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { idleMinutes: 45, fallbackInstanceTypes: ['t3a.medium'] }));
    expect(json(both).message).toBe('router dmt-dev is older than 0.46.0: upgrade it to change a workload\'s fallback types');
    // The other settings' answers are as they were.
    expect(json(await s.api(event('PUT', '/api/workloads/dmt-dev/shop/settings', 'dmt-operator', { idleMinutes: 45 }))).message).toBe('upgrade the router to 0.37.0');
  });

  it('is a workload\'s own: the organization\'s defaults, a type\'s and a router\'s refuse it as an unknown setting, nothing written or sent', async () => {
    const s = setup();
    const types = ['t3a.medium'];
    const organization = await s.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { defaults: { fallbackInstanceTypes: types } }));
    expect([organization.statusCode, json(organization).message]).toEqual([400, 'unknown setting fallbackInstanceTypes']);
    const type = await s.api(event('PUT', '/api/settings/types', 'dmt-admin', { types: [{ ...API_TYPE, settings: { fallbackInstanceTypes: types } }] }));
    expect([type.statusCode, json(type).message]).toEqual([400, 'type api: settings: unknown setting fallbackInstanceTypes']);
    const router = await s.api(event('PUT', '/api/routers/dmt-dev/settings', 'dmt-admin', { defaults: { fallbackInstanceTypes: types } }));
    expect([router.statusCode, json(router).message]).toEqual([400, 'unknown setting fallbackInstanceTypes']);
    expect([s.store.writes, s.calls]).toEqual([[], []]);
  });

  it('shows the list on the workload\'s view while the router\'s status has one, absent otherwise', async () => {
    const status = (types?: string[]): Invoke => async (_r, payload) => (payload.action === 'status' ? { workloadId: payload.workloadId, state: 'AWAKE', fallbacks: [], ...(types ? { fallbackInstanceTypes: types } : {}) } : null);
    const some = json(await setup({ invoke: status(['t3a.medium', 'm5.large']) }).api(event('GET', '/api/workloads/dmt-dev/shop', 'dmt-viewer')));
    expect(some.fallbackInstanceTypes).toEqual(['t3a.medium', 'm5.large']);
    const none = json(await setup({ invoke: status() }).api(event('GET', '/api/workloads/dmt-dev/shop', 'dmt-viewer')));
    expect([none.state, 'fallbackInstanceTypes' in none]).toEqual(['AWAKE', false]);
  });
});
