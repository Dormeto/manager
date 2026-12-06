import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGoogle, createGoogleSource, type GoogleConnection } from '@dormeto/google';
import type { InstalledRouter } from '@dormeto/operations';
import type { GooglePinFile } from '@dormeto/fleet';
import { createApi, RouterError, routerInvoker, type ApiEvent, type AuditEntry, type Invoke } from '../src/api.js';
import { GOOGLE_ANSWER, GOOGLE_RECORD, NO_GOOGLE_ANSWER } from './google-connection.js';

const ROUTERS = [
  { name: 'dmt-dev', region: 'eu-west-1', controller: 'dmt-dev-controller' },
  { name: 'dmt-test', region: 'eu-west-3', controller: 'dmt-test-controller' },
];
const NOW = Date.UTC(2026, 9, 4, 12, 0);

function setup(invoke: Invoke) {
  const audit: AuditEntry[] = [];
  const api = createApi({
    routers: ROUTERS,
    invoke,
    audit: { write: async (entry) => { audit.push(entry); }, list: async () => audit },
    now: () => NOW,
    newId: () => 'id-1',
    version: '0.1.0',
  });
  return { api, audit };
}

function event(method: string, path: string, groups: string | null = 'dmt-viewer', body?: unknown): ApiEvent {
  const claims: Record<string, string> = { email: 'ops@example.com', sub: 'u-1' };
  if (groups !== null) claims['cognito:groups'] = `[${groups}]`;
  return {
    rawPath: path,
    requestContext: { http: { method }, authorizer: { jwt: { claims } } },
    body: body === undefined ? undefined : JSON.stringify(body),
  };
}

const json = (res: { body?: string }) => JSON.parse(res.body ?? 'null');

describe('health and identity', () => {
  it('answers health without authentication', async () => {
    const { api } = setup(async () => ({}));
    const res = await api({ rawPath: '/api/health', requestContext: { http: { method: 'GET' } } });
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ status: 'ok', version: '0.1.0' });
  });

  it('derives the role from the highest built-in Cognito group, member by default', async () => {
    const { api } = setup(async () => ({}));
    expect(json(await api(event('GET', '/api/me', 'dmt-viewer dmt-admin')))).toEqual({ email: 'ops@example.com', groups: [], role: 'admin', effectiveRole: 'admin', grants: [{ tags: {}, permissions: ['read', 'wake', 'nap'] }] });
    expect(json(await api(event('GET', '/api/me', 'dmt-operator'))).role).toBe('operator');
    expect(json(await api(event('GET', '/api/me', null))).role).toBe('member');
  });

  it('rejects calls without identity', async () => {
    const { api } = setup(async () => ({}));
    const res = await api({ rawPath: '/api/workloads', requestContext: { http: { method: 'GET' } } });
    expect(res.statusCode).toBe(401);
  });
});

describe('workloads', () => {
  it('lists the workloads of every router, a failing router reported apart', async () => {
    const { api } = setup(async (router) => {
      if (router.name === 'dmt-test') throw new RouterError('router unreachable');
      return { router: { name: 'dmt-dev', version: '0.11.0', build: 'abc' }, workloads: [{ workloadId: 'demo', state: 'AWAKE' }] };
    });
    const res = await api(event('GET', '/api/workloads'));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({
      workloads: [{ router: 'dmt-dev', region: 'eu-west-1', workloadId: 'demo', state: 'AWAKE', can: { wake: false, nap: false } }], total: 1, byState: { AWAKE: 1 }, stats7d: { wakes: 0, ignored: 0, deferred: 0 }, cursor: null,
      errors: [{ router: 'dmt-test', message: 'router unreachable' }],
    });
  });

  it('lists the routers with their version (routers older than 0.16, through list)', async () => {
    const { api } = setup(async (router, payload) => {
      if (payload.action === 'router') throw new RouterError('unknown action: router');
      return {
        router: { name: router.name, version: '0.11.2', build: 'abc', checkSchedule: 'rate(5 minutes)', lastScheduledCheckAt: '2026-10-04T11:58:00.000Z' },
        workloads: [{}, {}],
      };
    });
    expect(json(await api(event('GET', '/api/routers'))).routers[0]).toEqual({
      name: 'dmt-dev', region: 'eu-west-1', cloud: 'aws', source: 'terraform', version: '0.11.2', build: 'abc', workloads: 2,
      checkSchedule: 'rate(5 minutes)', lastScheduledCheckAt: '2026-10-04T11:58:00.000Z', reporting: false,
    });
  });

  it('reads the live status of a workload', async () => {
    const calls: unknown[] = [];
    const { api } = setup(async (router, payload) => { calls.push([router.name, payload]); return { workloadId: 'demo', state: 'ASLEEP' }; });
    const res = await api(event('GET', '/api/workloads/dmt-dev/demo'));
    expect(json(res)).toEqual({ workloadId: 'demo', state: 'ASLEEP', url: null, region: 'eu-west-1', can: { wake: false, nap: false }, description: null });
    expect(calls).toEqual([['dmt-dev', { action: 'status', workloadId: 'demo' }]]);
  });

  it('answers 404 for an unknown router, 400 for an invalid workload id', async () => {
    const { api } = setup(async () => ({}));
    expect((await api(event('GET', '/api/workloads/nope/demo'))).statusCode).toBe(404);
    expect((await api(event('GET', '/api/workloads/dmt-dev/..%2Fx'))).statusCode).toBe(400);
  });

  it('maps router errors to 502', async () => {
    const { api } = setup(async () => { throw new RouterError('workload not configured: demo'); });
    const res = await api(event('GET', '/api/workloads/dmt-dev/demo'));
    expect(res.statusCode).toBe(502);
    expect(json(res)).toEqual({ error: 'router_error', message: 'workload not configured: demo' });
  });

  it('maps a router\'s refusal by its code: invalid 400, not found 404, conflict 409; unsupported stays 502 (refusals design §1)', async () => {
    for (const [code, status, error] of [['invalid', 400, 'bad_request'], ['not_found', 404, 'not_found'], ['conflict', 409, 'conflict'], ['unsupported', 502, 'router_error']] as const) {
      const { api } = setup(async () => { throw new RouterError('the router refuses', code); });
      const res = await api(event('GET', '/api/workloads/dmt-dev/demo'));
      expect([res.statusCode, json(res)], code).toEqual([status, { error, message: 'the router refuses' }]);
    }
  });
});

describe('actions', () => {
  it('nap and wake need the operator role', async () => {
    const { api, audit } = setup(async () => ({}));
    expect((await api(event('POST', '/api/workloads/dmt-dev/demo/nap', 'dmt-viewer'))).statusCode).toBe(403);
    expect((await api(event('POST', '/api/workloads/dmt-dev/demo/wake'))).statusCode).toBe(403);
    // The refusals are audited, with their reason.
    expect(audit.map((e) => [e.action, e.result, e.reason])).toEqual([['nap', 'refused', 'operator role required'], ['wake', 'refused', 'operator role required']]);
  });

  it('nap is requested asynchronously from a router older than 0.16, and audited', async () => {
    const calls: unknown[] = [];
    const { api, audit } = setup(async (router, payload, options) => {
      calls.push([payload, options]);
      if (payload.action === 'request-nap') throw new RouterError('unknown action: request-nap');
      return null;
    });
    const res = await api(event('POST', '/api/workloads/dmt-dev/demo/nap', 'dmt-operator'));
    expect(res.statusCode).toBe(202);
    expect(calls).toEqual([[{ action: 'request-nap', workloadId: 'demo', by: 'ops@example.com' }, undefined], [{ action: 'nap', workloadId: 'demo' }, { async: true }]]);
    expect(audit).toEqual([{ id: 'id-1', at: '2026-10-04T12:00:00.000Z', who: 'ops@example.com', role: 'operator', action: 'nap', target: 'dmt-dev/demo', result: 'requested', groups: [] }]);
  });

  it('wake forces the wake, records who asked and is audited', async () => {
    const calls: unknown[] = [];
    const { api, audit } = setup(async (router, payload) => { calls.push(payload); return { state: 'WAKING' }; });
    const res = await api(event('POST', '/api/workloads/dmt-dev/demo/wake', 'dmt-admin'));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toEqual({ state: 'WAKING' });
    expect(calls).toEqual([{ action: 'force-wake', workloadId: 'demo', by: 'ops@example.com' }]);
    expect(audit[0]).toMatchObject({ action: 'wake', target: 'dmt-dev/demo', result: 'WAKING' });
  });

  it('rename gives a workload a new name for people, checked, audited; a Terraform workload is a conflict', async () => {
    const calls: Record<string, unknown>[] = [];
    const { api, audit } = setup(async (_router, payload) => {
      calls.push(payload);
      if (payload.workloadId === 'tf') throw new RouterError('workload tf was written by Terraform: set name in its workload module');
      return { workloadId: payload.workloadId, name: payload.name };
    });
    expect((await api(event('POST', '/api/workloads/dmt-dev/demo/rename', 'dmt-viewer', { name: 'Shop' }))).statusCode).toBe(403);
    const res = await api(event('POST', '/api/workloads/dmt-dev/demo/rename', 'dmt-operator', { name: '  Shop front ' }));
    expect([res.statusCode, json(res)]).toEqual([200, { workloadId: 'demo', name: 'Shop front' }]);
    expect(calls).toEqual([{ action: 'rename', workloadId: 'demo', name: 'Shop front', by: 'ops@example.com' }]);
    expect(audit.at(-1)).toMatchObject({ action: 'rename', target: 'dmt-dev/demo', result: 'Shop front' });
    for (const name of ['  ', 'x'.repeat(65), 42]) expect((await api(event('POST', '/api/workloads/dmt-dev/demo/rename', 'dmt-operator', { name }))).statusCode).toBe(400);
    expect((await api(event('POST', '/api/workloads/dmt-dev/tf/rename', 'dmt-operator', { name: 'x' }))).statusCode).toBe(409);
  });

  it('a failed action is audited with its error', async () => {
    const { api, audit } = setup(async () => { throw new RouterError('throttled'); });
    expect((await api(event('POST', '/api/workloads/dmt-dev/demo/wake', 'dmt-operator'))).statusCode).toBe(502);
    expect(audit[0]).toMatchObject({ action: 'wake', result: 'error: throttled' });
  });
});

describe('audit', () => {
  it('lists the audit for admins only', async () => {
    const { api } = setup(async () => ({ state: 'WAKING' }));
    await api(event('POST', '/api/workloads/dmt-dev/demo/wake', 'dmt-operator'));
    expect((await api(event('GET', '/api/audit', 'dmt-operator'))).statusCode).toBe(403);
    const res = await api(event('GET', '/api/audit', 'dmt-admin'));
    expect(json(res).entries).toHaveLength(1);
  });

  it('answers 404 for an unknown route', async () => {
    const { api } = setup(async () => ({}));
    expect((await api(event('GET', '/api/nothing'))).statusCode).toBe(404);
  });
});

describe('the Google Cloud connection', () => {
  const record = {
    project: 'dormeto-host', projectNumber: '1034397096264', pool: 'dmt-dev', provider: 'aws-121014831971', scopes: ['projects/dormeto-dev'],
    serviceAccounts: { discovery: 'dmt-dev-discovery@dormeto-host.iam.gserviceaccount.com', command: 'dmt-dev-command@dormeto-host.iam.gserviceaccount.com' },
    routers: [{ project: 'dormeto-dev', region: 'europe-west1' }, { project: 'dormeto-dev', region: 'us-central1' }],
    googleAdded: [], connectedAt: '2026-11-09T10:00:00.000Z', connectedBy: 'cli', cli: '0.14.0',
  };
  const aws = { name: 'dmt-dev', account: '121014831971', region: 'eu-west-1', controller: 'arn:aws:lambda:eu-west-1:121014831971:function:c', onboarder: 'o', version: '0.39.0', build: 'b', installedBy: 'a@example.com', installedAt: '2026-10-01T00:00:00.000Z' };

  const viaIam = (method: string, path: string, body?: unknown): ApiEvent => ({
    rawPath: path, requestContext: { http: { method }, authorizer: { iam: { accountId: '121014831971', userArn: 'arn:aws:iam::121014831971:user/cli', userId: 'AIDAX' } } },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  function connected() {
    const store = new Map<string, any>([[`${aws.account}#${aws.region}`, aws]]);
    let stored: typeof record | null = null;
    const audit: AuditEntry[] = [];
    const api = createApi({
      routers: ROUTERS, invoke: async () => ({}), audit: { write: async (e) => { audit.push(e); }, list: async () => audit },
      now: () => NOW, newId: () => 'id-1', version: '0.1.0', managerAccount: '121014831971',
      google: {
        get: async () => stored, put: async (r) => { stored = r as typeof record; }, delete: async () => { stored = null; },
        routers: { list: async () => [...store.values()], put: async (r) => { store.set(`${r.account}#${r.region}`, r); }, delete: async (account, region) => { store.delete(`${account}#${region}`); } },
      },
    });
    return { api, audit, store, stored: () => stored };
  }

  it('refuses a viewer\'s PUT', async () => {
    const { api, stored } = connected();
    expect((await api(event('PUT', '/api/discovery/google', 'dmt-viewer', record))).statusCode).toBe(403);
    expect(stored()).toBeNull();
  });

  // dormeto gcp connect writes it through /iam: a dashboard administrator can't unregister the fleet's Google Cloud routers by
  // mistake.
  it('takes writes from IAM callers only: a Cognito administrator\'s PUT and DELETE under /api are refused; viewers read it under both', async () => {
    const { api, stored, store } = connected();
    const refusal = { error: 'forbidden', message: 'the Google Cloud connection is written by dormeto gcp connect and removed by dormeto gcp disconnect (through /iam): the dashboard only reads it' };
    const put = await api(event('PUT', '/api/discovery/google', 'dmt-admin', record));
    expect([put.statusCode, json(put)]).toEqual([403, refusal]);
    expect(stored()).toBeNull();
    expect((await api(viaIam('PUT', '/iam/discovery/google', record))).statusCode).toBe(200);
    const removed = await api(event('DELETE', '/api/discovery/google', 'dmt-admin'));
    expect([removed.statusCode, json(removed)]).toEqual([403, refusal]);
    expect(stored()).toEqual(record);
    expect(store.has('dormeto-dev#europe-west1')).toBe(true);
    expect(json(await api(event('GET', '/api/discovery/google', 'dmt-viewer')))).toEqual({ connection: record });
    expect(json(await api(viaIam('GET', '/iam/discovery/google')))).toEqual({ connection: record });
  });

  it('stores an administrator\'s record, registers its routers and audits it', async () => {
    const { api, store, audit } = connected();
    const res = await api(viaIam('PUT', '/iam/discovery/google', record));
    expect(res.statusCode).toBe(200);
    expect(json(await api(event('GET', '/api/discovery/google', 'dmt-viewer')))).toEqual({ connection: record });
    expect(store.get('dormeto-dev#europe-west1')).toEqual({
      name: 'dmtr-europe-west1', account: 'dormeto-dev', region: 'europe-west1', controller: '', onboarder: '', version: '', build: '', installedBy: 'cli',
      cloud: 'gcp', installedAt: record.connectedAt,
    });
    expect(store.has('dormeto-dev#us-central1')).toBe(true);
    expect(audit.map((e) => [e.action, e.target, e.result.startsWith('error')])).toEqual([['google-connection', 'dormeto-host', false]]);
  });

  it('keeps what discovery learnt of a router the record names again', async () => {
    const { api, store } = connected();
    await api(viaIam('PUT', '/iam/discovery/google', record));
    store.set('dormeto-dev#europe-west1', { ...store.get('dormeto-dev#europe-west1'), controller: 'https://c.run.app', version: '0.40.0' });
    await api(viaIam('PUT', '/iam/discovery/google', record));
    expect(store.get('dormeto-dev#europe-west1').controller).toBe('https://c.run.app');
    expect(store.get('dormeto-dev#europe-west1').version).toBe('0.40.0');
  });

  it('registers a router with the controller and version the record carries, and updates them on a later PUT', async () => {
    const { api, store } = connected();
    const withUrl = (controller: string, version: string) => ({ ...record, routers: [{ ...record.routers[0], controller, version }] });
    expect((await api(viaIam('PUT', '/iam/discovery/google', withUrl('https://dmtr-europe-west1-controller-abc-ew.a.run.app', '0.40.0')))).statusCode).toBe(200);
    expect(store.get('dormeto-dev#europe-west1')).toMatchObject({ controller: 'https://dmtr-europe-west1-controller-abc-ew.a.run.app', version: '0.40.0' });
    await api(viaIam('PUT', '/iam/discovery/google', withUrl('https://dmtr-europe-west1-controller-abc-ew.a.run.app', '0.41.0')));
    expect(store.get('dormeto-dev#europe-west1').version).toBe('0.41.0');
    await api(viaIam('PUT', '/iam/discovery/google', withUrl('', '')));
    expect(store.get('dormeto-dev#europe-west1')).toMatchObject({ controller: 'https://dmtr-europe-west1-controller-abc-ew.a.run.app', version: '0.41.0' });
  });

  it('refuses a controller that is not an https run.app URL and a version that is not semver', async () => {
    const { api } = connected();
    for (const bad of [{ controller: 'http://x.a.run.app' }, { controller: 'https://example.com' }, { version: 'latest' }, { version: 4 }]) {
      const res = await api(viaIam('PUT', '/iam/discovery/google', { ...record, routers: [{ ...record.routers[0], ...bad }] }));
      expect(res.statusCode).toBe(400);
    }
  });

  it('refuses a pool, provider, scope, service account or controller host that is not the shape connect writes', async () => {
    const { api, store } = connected();
    const accounts = record.serviceAccounts;
    const named = 'serviceAccounts must be dmt-dev-discovery@dormeto-host.iam.gserviceaccount.com and dmt-dev-command@dormeto-host.iam.gserviceaccount.com';
    const scopes = 'scopes must each be organizations/<number>, folders/<number> or projects/<project ID>';
    const controller = 'routers[].controller must be an https://….run.app URL or empty';
    for (const [bad, message] of [
      [{ pool: 'workload-pool' }, 'pool must be dmt-<env>'], [{ pool: 'dmt-' }, 'pool must be dmt-<env>'], [{ pool: 'dmt-Dev' }, 'pool must be dmt-<env>'],
      [{ provider: 'oidc' }, 'provider must be aws-121014831971'], [{ provider: 'aws' }, 'provider must be aws-121014831971'],
      [{ provider: 'aws-999999999999' }, 'provider must be aws-121014831971'], [{ provider: 'AWS-121014831971' }, 'provider must be aws-121014831971'],
      [{ scopes: ['projects/dormeto-dev', 'billingAccounts/01ABCD'] }, scopes], [{ scopes: ['organizations/acme'] }, scopes], [{ scopes: ['folders/'] }, scopes],
      [{ scopes: ['projects/123456789012'] }, scopes],
      [{ serviceAccounts: { ...accounts, discovery: 'dmt-dev-discovery@another-project.iam.gserviceaccount.com' } }, named],
      [{ serviceAccounts: { ...accounts, command: 'someone@dormeto-host.iam.gserviceaccount.com' } }, named],
      [{ serviceAccounts: { discovery: accounts.command, command: accounts.discovery } }, named],
      [{ pool: 'dmt-prod' }, 'serviceAccounts must be dmt-prod-discovery@dormeto-host.iam.gserviceaccount.com and dmt-prod-command@dormeto-host.iam.gserviceaccount.com'],
      [{ routers: [{ ...record.routers[0], controller: 'https://a..run.app' }] }, controller], [{ routers: [{ ...record.routers[0], controller: 'https://.run.app' }] }, controller],
      [{ routers: [{ ...record.routers[0], controller: 'https://-a.run.app' }] }, controller], [{ routers: [{ ...record.routers[0], controller: 'https://run.app' }] }, controller],
    ] as [Record<string, unknown>, string][]) {
      const res = await api(viaIam('PUT', '/iam/discovery/google', { ...record, ...bad }));
      expect([res.statusCode, json(res).message], JSON.stringify(bad)).toEqual([400, message]);
    }
    expect([...store.keys()]).toEqual(['121014831971#eu-west-1']);
  });

  it('takes the scopes connect writes, and a router version with a prerelease (a dev router) as the router reports it', async () => {
    const { api, store } = connected();
    const dev = { ...record.routers[0], controller: 'https://dmtr-europe-west1-controller-abc-ew.a.run.app', version: '0.40.0-dev.1' };
    const res = await api(viaIam('PUT', '/iam/discovery/google', { ...record, scopes: ['organizations/123456789', 'folders/42', 'projects/dormeto-dev'], routers: [dev] }));
    expect(res.statusCode).toBe(200);
    expect(store.get('dormeto-dev#europe-west1')).toMatchObject({ controller: dev.controller, version: '0.40.0-dev.1' });
  });

  it('unregisters the routers a later PUT drops, and never an AWS one', async () => {
    const { api, store } = connected();
    await api(viaIam('PUT', '/iam/discovery/google', record));
    await api(viaIam('PUT', '/iam/discovery/google', { ...record, routers: [record.routers[0]] }));
    expect([...store.keys()].sort()).toEqual(['121014831971#eu-west-1', 'dormeto-dev#europe-west1']);
  });

  it('refuses a 12-digit project, a bad region and a missing field', async () => {
    const { api, store } = connected();
    for (const bad of [
      { ...record, project: '123456789012' },
      { ...record, routers: [{ project: '123456789012', region: 'europe-west1' }] },
      { ...record, routers: [{ project: 'dormeto-dev', region: 'eu-west-1' }] },
      { ...record, pool: undefined },
    ]) expect((await api(viaIam('PUT', '/iam/discovery/google', bad))).statusCode).toBe(400);
    expect([...store.keys()]).toEqual(['121014831971#eu-west-1']);
  });

  it('answers a GET with no connection as null', async () => {
    const { api } = connected();
    expect(json(await api(event('GET', '/api/discovery/google', 'dmt-admin')))).toEqual(NO_GOOGLE_ANSWER);
  });

  // The answers the dashboard's Discovery settings read (its test reads the same fixture).
  it('answers the record connect wrote as { connection }, and { connection: null } once disconnected: google-connection.ts', async () => {
    const { api } = connected();
    expect((await api(viaIam('PUT', '/iam/discovery/google', GOOGLE_RECORD))).statusCode).toBe(200);
    expect(json(await api(event('GET', '/api/discovery/google', 'dmt-viewer')))).toEqual(GOOGLE_ANSWER);
    expect((await api(viaIam('DELETE', '/iam/discovery/google'))).statusCode).toBe(200);
    expect(json(await api(event('GET', '/api/discovery/google', 'dmt-viewer')))).toEqual(NO_GOOGLE_ANSWER);
  });

  it('deletes the record and the Google Cloud routers, keeping the AWS ones', async () => {
    const { api, store, stored, audit } = connected();
    await api(viaIam('PUT', '/iam/discovery/google', record));
    expect((await api(event('DELETE', '/api/discovery/google', 'dmt-operator'))).statusCode).toBe(403);
    expect((await api(viaIam('DELETE', '/iam/discovery/google'))).statusCode).toBe(200);
    expect(stored()).toBeNull();
    expect([...store.keys()]).toEqual(['121014831971#eu-west-1']);
    expect(audit.at(-1)?.action).toBe('google-connection');
  });
});

describe('Google Cloud routers', () => {
  const CONTROLLER = 'https://dmtr-europe-west2-controller-abc123-nw.a.run.app';
  const OTHER = 'https://dmtr-us-central1-controller-abc123-uc.a.run.app';
  const COMMAND = 'dmt-dev-command@dormeto-host.iam.gserviceaccount.com';
  const NAME = 'dmtr-dormeto-dev-europe-west2';
  const record: GoogleConnection = {
    project: 'dormeto-host', projectNumber: '1034397096264', pool: 'dmt-dev', provider: 'aws-121014831971', scopes: ['projects/dormeto-host'],
    serviceAccounts: { discovery: 'dmt-dev-discovery@dormeto-host.iam.gserviceaccount.com', command: COMMAND },
    routers: [{ project: 'dormeto-dev', region: 'europe-west2' }], googleAdded: [], connectedAt: '2026-11-09T10:00:00.000Z', connectedBy: 'cli', cli: '0.14.0',
  };
  const gcp = (over: Partial<InstalledRouter> = {}): InstalledRouter => ({
    name: 'dmtr-europe-west2', account: 'dormeto-dev', region: 'europe-west2', controller: CONTROLLER, onboarder: '', version: '0.40.0', build: '',
    // Registered before the tests' clock (NOW).
    installedBy: 'cli', cloud: 'gcp', installedAt: '2026-10-01T10:00:00.000Z', ...over,
  });
  type Seen = { url: string; method: string; headers: Record<string, string>; body: string };
  const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const EVENTS = { url: 'https://abc123.execute-api.eu-west-1.amazonaws.com/routers/credentials', audience: 'https://abc123.execute-api.eu-west-1.amazonaws.com' };
  const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
  const claimsOf = (authorization: string) => JSON.parse(Buffer.from(authorization.replace(/^Bearer /, '').split('.')[1]!, 'base64url').toString());

  // The manager as index.ts builds it: the invoker's Google transport over a fake Google (its STS, iamcredentials and the
  // controllers, which `controller` answers), the AWS routers of Terraform called through Lambda (recorded).
  // `tokens` answers Google's token endpoints first when it returns a Response.
  // `call`: the connection's Google API calls (a project's number read as the discovery account), none by default.
  // `reports`: the manager has the routers' reports (where they ask for credentials goes with each manager-settings push).
  // `connect`: the connection's API, its registry the routers' (dormeto gcp connect writes through /iam).
  // `pin`: the release's Google Cloud router image (the bundled file's when none); `routerVersion`: the manager's router;
  // `summaries`: the routers' reports; `now`: the clock; `visible`: the caller's perimeter.
  function manager({ routers = [gcp()], controller = () => answer(200, {}), tokens, call, reports, connect, pin, routerVersion = '0.40.0', summaries, now = () => NOW, visible }: {
    routers?: InstalledRouter[]; controller?: (req: Seen, payload: Record<string, unknown>) => Response; tokens?: (req: Seen) => Response | undefined;
    call?: <T>(sa: string, method: string, url: string) => Promise<T>; reports?: boolean; connect?: boolean;
    pin?: GooglePinFile; routerVersion?: string; summaries?: Record<string, unknown>[]; now?: () => number; visible?: (identity: unknown, item: { account?: string; region: string }) => boolean;
  } = {}) {
    const registry = [...routers];
    const seen: Seen[] = [];
    let n = 0;
    const fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const req: Seen = { url: String(input), method: init?.method ?? 'GET', headers: { ...(init?.headers as Record<string, string>) }, body: String(init?.body ?? '') };
      seen.push(req);
      const own = tokens?.(req);
      if (own) return own;
      if (req.url === 'https://sts.googleapis.com/v1/token') return answer(200, { access_token: `federated-${++n}`, expires_in: 3600 });
      if (req.url.endsWith(':generateIdToken')) return answer(200, { token: jwt({ aud: (JSON.parse(req.body) as { audience: string }).audience, exp: Math.floor(NOW / 1000) + 3600, n: ++n }) });
      return controller(req, JSON.parse(req.body) as Record<string, unknown>);
    };
    const source = createGoogleSource({
      read: async () => record,
      create: (connection) => createGoogle({ connection, credentials: { accessKeyId: 'ASIAEXAMPLE', secretAccessKey: 'secret' }, fetch: fetch as typeof globalThis.fetch, now: () => NOW }),
    });
    const aws: unknown[] = [];
    const invoke = routerInvoker(async (router, input) => {
      aws.push([router.name, JSON.parse(Buffer.from(input.Payload).toString())]);
      return { Payload: new Uint8Array(Buffer.from(JSON.stringify({ workloads: [] }))) };
    }, { current: () => source.current(), env: 'dev', routerVersion });
    const audit: AuditEntry[] = [];
    const created: unknown[] = [];
    const settings = { doc: null as Record<string, unknown> | null };
    const api = createApi({
      routers: ROUTERS, invoke, audit: { write: async (e) => { audit.push(e); }, list: async () => audit }, now, newId: () => 'id-1', version: '0.1.0',
      routerVersion, managerAccount: '121014831971', ...(pin ? { googlePin: pin } : {}), ...(visible ? { visible } : {}),
      ...(summaries ? { fleet: { listRouters: async () => summaries, listWorkloads: async () => [], getWorkload: async () => null } as never } : {}),
      operations: {
        installedRouters: async () => registry, list: async () => [], get: async () => null,
        create: async (type, input, by) => { created.push([type, input]); return { id: 'op-1', type, input, by } as never; },
      },
      globalSettings: {
        read: async () => settings.doc, write: async (doc) => { settings.doc = doc; return '"5d41402abc4b2a76b9719d911017c592"'; },
        current: async () => (settings.doc ? { doc: settings.doc, etag: '"5d41402abc4b2a76b9719d911017c592"' } : null),
      },
      ...(call || connect ? {
        google: {
          get: async () => record, put: async () => {}, delete: async () => {},
          routers: {
            list: async () => registry,
            put: async (r: InstalledRouter) => { registry.splice(0, registry.length, ...registry.filter((i) => i.account !== r.account || i.region !== r.region), r); },
            delete: async () => {},
          },
          ...(call ? { call } : {}),
        },
      } : {}),
      ...(reports ? {
        routerReports: {
          events: EVENTS, roleArn: 'arn:aws:iam::121014831971:role/dmt-dev-manager-router-report',
          bus: { name: 'dmt-dev-manager', arn: 'arn:aws:events:eu-west-1:121014831971:event-bus/dmt-dev-manager', region: 'eu-west-1' },
          assume: async () => { throw new Error('no router asks for credentials here'); },
        },
      } : {}),
    });
    const actions = () => seen.filter((s) => s.url.endsWith('/v1/actions')).map((s) => ({ url: s.url, payload: JSON.parse(s.body) as Record<string, unknown>, authorization: s.headers['authorization']! }));
    return { api, seen, actions, aws, audit, created, settings, registry };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends a nap to the controller\'s /v1/actions as request-nap, with a bearer ID token of the command account for the controller', async () => {
    const m = manager({ controller: () => answer(200, { requested: true }) });
    const res = await m.api(event('POST', `/api/workloads/${NAME}/demo/nap`, 'dmt-operator'));
    expect(res.statusCode).toBe(202);
    const [call, ...more] = m.actions();
    expect(more).toEqual([]);
    expect(call!.url).toBe(`${CONTROLLER}/v1/actions`);
    expect(call!.payload).toEqual({ action: 'request-nap', workloadId: 'demo', by: 'ops@example.com', refusals: true });
    expect(claimsOf(call!.authorization)).toMatchObject({ aud: CONTROLLER });
    const asked = m.seen.filter((s) => s.url === `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${COMMAND}:generateIdToken`);
    expect(asked.map((s) => JSON.parse(s.body))).toEqual([{ audience: CONTROLLER, includeEmail: true }]);
    expect(m.aws).toEqual([]);
    expect(m.audit.at(-1)).toMatchObject({ action: 'nap', target: `${NAME}/demo`, result: 'requested' });
  });

  it('reads a refusal the controller answers as the AWS one: its code decides the status', async () => {
    const m = manager({ controller: () => answer(200, { refused: { code: 'not_found', message: 'workload not configured: gone' } }) });
    const res = await m.api(event('POST', `/api/workloads/${NAME}/gone/wake`, 'dmt-operator'));
    expect([res.statusCode, json(res)]).toEqual([404, { error: 'not_found', message: 'workload not configured: gone' }]);
  });

  it('answers Google\'s 403 with 409 and the refusal no_access, the connect command in its words', async () => {
    const m = manager({ controller: () => new Response('<html><title>403 Forbidden</title></html>', { status: 403, headers: { 'content-type': 'text/html' } }) });
    const res = await m.api(event('POST', `/api/workloads/${NAME}/demo/nap`, 'dmt-operator'));
    expect([res.statusCode, json(res)]).toEqual([409, {
      error: 'no_access', message: 'the manager\'s accounts can\'t reach the router: dormeto gcp connect --project dormeto-host --profile <profile> --env dev (Google: dmtr-europe-west2-controller-abc123-nw.a.run.app 403: 403 Forbidden)',
    }]);
    expect(m.audit.at(-1)?.result).toBe('error: the manager\'s accounts can\'t reach the router: dormeto gcp connect --project dormeto-host --profile <profile> --env dev (Google: dmtr-europe-west2-controller-abc123-nw.a.run.app 403: 403 Forbidden)');
  });

  it('answers a connection broken at the token (STS invalid_target, iamcredentials 404) as no_access; STS\'s 503 stays a router error', async () => {
    const command = 'the manager\'s accounts can\'t reach the router: dormeto gcp connect --project dormeto-host --profile <profile> --env dev';
    const access = { error: 'no_access', message: `${command} (Google: sts.googleapis.com 400 invalid_target: The target service indicated by the "audience" parameters is invalid.)` };
    const gone = manager({ tokens: (req) => (req.url === 'https://sts.googleapis.com/v1/token' ? answer(400, { error: 'invalid_target', error_description: 'The target service indicated by the "audience" parameters is invalid.' }) : undefined) });
    const res = await gone.api(event('POST', `/api/workloads/${NAME}/demo/wake`, 'dmt-operator'));
    expect([res.statusCode, json(res)]).toEqual([409, access]);
    const deleted = manager({ tokens: (req) => (req.url.endsWith(':generateIdToken') ? answer(404, { error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } }) : undefined) });
    const listed = json(await deleted.api(event('GET', '/api/workloads', 'dmt-operator')));
    expect(listed.errors).toEqual([{ router: NAME, message: `${command} (Google: iamcredentials.googleapis.com 404 NOT_FOUND: Not found)` }]);
    expect(deleted.actions()).toEqual([]);
    const down = manager({ tokens: (req) => (req.url === 'https://sts.googleapis.com/v1/token' ? new Response('<html>Service Unavailable</html>', { status: 503 }) : undefined) });
    const failed = await down.api(event('POST', `/api/workloads/${NAME}/demo/wake`, 'dmt-operator'));
    expect([failed.statusCode, json(failed).error]).toEqual([502, 'router_error']);
  });

  it('answers router_too_old for a 0.39.0 router without calling it, the install command with the pinned version', async () => {
    const m = manager({ routers: [gcp({ version: '0.39.0' })] });
    const res = await m.api(event('POST', `/api/workloads/${NAME}/demo/wake`, 'dmt-operator'));
    expect([res.statusCode, json(res)]).toEqual([409, {
      error: 'router_too_old', message: 'router 0.39.0 can\'t report to the manager: dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.40.0',
    }]);
    expect(m.seen).toEqual([]);
  });

  it('calls a router of unknown version, and answers router_too_old when its controller has no /v1/actions (its JSON 404)', async () => {
    const m = manager({ routers: [gcp({ version: '' })], controller: () => answer(404, { error: 'no route for POST /v1/actions', reason: 'not-found' }) });
    const res = await m.api(event('GET', `/api/workloads/${NAME}/demo`, 'dmt-operator'));
    expect([res.statusCode, json(res)]).toEqual([409, {
      error: 'router_too_old', message: 'router older than 0.40.0 can\'t report to the manager: dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.40.0',
    }]);
    expect(m.actions()).toHaveLength(1);
  });

  // The Routers view gives the install command with the pinned version for a router too old, its version known or not.
  it('lists a router too old with its refusal and its registered version, one of unknown version with its refusal', async () => {
    const known = manager({ routers: [gcp({ version: '0.39.0' })] });
    expect(json(await known.api(event('GET', '/api/routers', 'dmt-viewer'))).routers.find((r: { name: string }) => r.name === NAME)).toEqual({
      name: NAME, region: 'europe-west2', account: 'dormeto-dev', cloud: 'gcp', source: 'cli', version: '0.39.0', refusal: 'router_too_old', reporting: false,
      error: 'router 0.39.0 can\'t report to the manager: dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.40.0',
      // No release names a Google Cloud image here: its upgrade is the CLI's (the verdict of every Google Cloud router's row).
      upgrade: { possible: false, reason: 'no-release', text: 'A Google Cloud router is upgraded with the CLI: dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.40.0' },
    });
    const unknown = manager({ routers: [gcp({ version: '' })], controller: () => answer(404, { error: 'no route for POST /v1/actions', reason: 'not-found' }) });
    const row = json(await unknown.api(event('GET', '/api/routers', 'dmt-viewer'))).routers.find((r: { name: string }) => r.name === NAME);
    expect([row.refusal, row.version, row.error]).toEqual(['router_too_old', undefined, 'router older than 0.40.0 can\'t report to the manager: dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.40.0']);
  });

  it('answers router_unknown for a router whose controller discovery hasn\'t found yet, without a call', async () => {
    const m = manager({ routers: [gcp({ controller: '' })] });
    const res = await m.api(event('POST', `/api/workloads/${NAME}/demo/wake`, 'dmt-operator'));
    expect([res.statusCode, json(res)]).toEqual([409, {
      error: 'router_unknown', message: 'discovery hasn\'t found this router\'s controller yet: dormeto gcp connect --project dormeto-host --profile <profile> --env dev again',
    }]);
    expect(m.seen).toEqual([]);
  });

  it('refuses install-router and uninstall-router for a Google Cloud router with 400 and the CLI\'s command, and upgrade-router with 409 while the release names no Google Cloud image', async () => {
    const m = manager();
    const install = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'install-router', account: 'dormeto-dev', region: 'europe-west2' }));
    expect([install.statusCode, json(install)]).toEqual([400, {
      error: 'bad_request', message: 'a Google Cloud router is installed with the CLI: dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.40.0',
    }]);
    const upgrade = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
    expect([upgrade.statusCode, json(upgrade)]).toEqual([409, {
      error: 'conflict', message: 'A Google Cloud router is upgraded with the CLI: dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.40.0',
    }]);
    // Decided from the manager's own release: the router is not asked.
    expect(m.actions()).toEqual([]);
    const uninstall = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'uninstall-router', router: NAME }));
    expect([uninstall.statusCode, json(uninstall)]).toEqual([400, {
      error: 'bad_request', message: 'a Google Cloud router is uninstalled with the CLI: dormeto gcp routers uninstall --project dormeto-dev --region europe-west2',
    }]);
    expect(m.created).toEqual([]);
    // An AWS account's install is as before.
    expect((await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'install-router', account: '038606077307', region: 'eu-west-1' }))).statusCode).toBe(202);
    expect(m.created).toEqual([['install-router', { account: '038606077307', region: 'eu-west-1' }]]);
  });

  // --- The upgrade from the manager (router upgrade design 2026-12-06 §6): one verdict, in the views and at the operation ---
  describe('the upgrade from the manager', () => {
    const sha = (c: string) => `sha256:${c.repeat(64)}`;
    const PIN = { version: '0.45.0', digests: { europe: sha('a'), us: sha('b'), asia: sha('c') }, access: 'acc-1' };
    const INSTALL = 'dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.45.0';
    const ALLOWED = { allowed: true, image: 'dormeto', access: 'acc-1', last: { state: 'none' } };
    // A router's `router` answer, with its `upgrade` (none on a router before the action).
    const info = (version: string, upgrade?: Record<string, unknown>) => answer(200, {
      router: { version, build: 'b' }, pauses: [], workloads: { total: 0, byState: {}, paused: 0, lastActivityAt: null },
      health: { status: 'ok', problems: [], checkSchedule: '*/5 * * * *', lastScheduledCheckAt: null }, configuration: { checkSchedule: { value: '*/5 * * * *', source: 'default' } },
      ...(upgrade ? { upgrade } : {}),
    });
    const summary = (version: string, over: Record<string, unknown> = {}) => ({
      account: 'dormeto-dev', region: 'europe-west2', name: NAME, version, build: 'b', checkSchedule: '*/5 * * * *', checkedAt: new Date(NOW - 60_000).toISOString(), durationMs: 10,
      health: { status: 'ok', problems: [] }, pauses: [], counts: {}, check: { checkedAt: new Date(NOW - 60_000).toISOString(), total: 1, received: [0] }, ...over,
    });
    const rowOf = async (m: ReturnType<typeof manager>, groups = 'dmt-viewer') => json(await m.api(event('GET', '/api/routers', groups))).routers.find((r: { name: string }) => r.name === NAME);
    // Each reason the router's answer decides, with its sentence.
    const REASONS: [string, Record<string, unknown> | undefined, Record<string, unknown>][] = [
      ['too-old', undefined, { possible: false, reason: 'too-old', text: `Routers before 0.45.0 are upgraded with the CLI: ${INSTALL}` }],
      ['own-image', { allowed: false, image: 'own', access: 'acc-1', last: { state: 'none' } }, {
        possible: false, reason: 'own-image', last: { state: 'none' },
        text: 'This router runs your own image: push router 0.45.0 to your registry and run dormeto gcp routers install --project dormeto-dev --region europe-west2 --image <your image>',
      }],
      ['upgrade-not-granted', { ...ALLOWED, allowed: false }, { possible: false, reason: 'upgrade-not-granted', last: { state: 'none' }, text: `This router's project has not allowed upgrades from the manager: ${INSTALL} --with upgrades` }],
      ['access-change', { ...ALLOWED, access: 'acc-0' }, { possible: false, reason: 'access-change', last: { state: 'none' }, text: `Router 0.45.0 needs access this router does not have, and a CLI that installs router 0.45.0: ${INSTALL}` }],
    ];

    it('shows a router that does not report its verdict from the router answer its row already reads: possible, or each reason with its sentence', async () => {
      const possible = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0', ALLOWED) });
      expect(await rowOf(possible)).toMatchObject({ version: '0.44.0', reporting: false, upgrade: { possible: true, to: '0.45.0', last: { state: 'none' } } });
      // One call a router: the row's own.
      expect(possible.actions().map((a) => a.payload.action)).toEqual(['router']);
      for (const [, upgrade, verdict] of REASONS) {
        const m = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0', upgrade) });
        expect((await rowOf(m)).upgrade).toEqual(verdict);
        expect(m.actions()).toHaveLength(1);
      }
      // Up to date, from the version the router answers; the registry's is older.
      const current = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.45.0', { ...ALLOWED, last: { state: 'done', version: '0.45.0' } }) });
      expect((await rowOf(current)).upgrade).toEqual({ possible: false, reason: 'up-to-date', last: { state: 'done', version: '0.45.0' } });
      // No release names a Google Cloud image (a pin file with no version), or it names another version. The pin is given:
      // the bundled file is the last release's, which a release rewrites.
      for (const pin of [{ version: null }, { ...PIN, version: '0.44.0' }]) {
        const m = manager({ pin, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0', ALLOWED) });
        expect((await rowOf(m)).upgrade).toEqual({ possible: false, reason: 'no-release', last: { state: 'none' }, text: `A Google Cloud router is upgraded with the CLI: ${INSTALL}` });
      }
    });

    it('says too-old for a router the manager cannot call, without a call, and nothing for a router that did not answer', async () => {
      const old = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.39.0' })] });
      expect(await rowOf(old)).toMatchObject({ refusal: 'router_too_old', upgrade: { possible: false, reason: 'too-old', text: `Routers before 0.45.0 are upgraded with the CLI: ${INSTALL}` } });
      expect(old.actions()).toEqual([]);
      const unknown = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '' })], controller: () => answer(404, { error: 'no route for POST /v1/actions', reason: 'not-found' }) });
      expect(await rowOf(unknown)).toMatchObject({ refusal: 'router_too_old', upgrade: { possible: false, reason: 'too-old' } });
      const failing = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => answer(500, { error: 'boom' }) });
      const row = await rowOf(failing);
      expect(row.error).toBeTruthy();
      expect(row).not.toHaveProperty('upgrade');
    });

    // A later release, which a router with the action (0.45.0) is behind.
    const NEXT = { ...PIN, version: '0.46.0' };
    const NEXT_INSTALL = 'dormeto gcp routers install --project dormeto-dev --region europe-west2 --version 0.46.0';

    it('decides a reporting router\'s verdict without a call when the release or its version says: no release, up to date, or a router before the upgrade action', async () => {
      const current = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')] });
      expect(await rowOf(current)).toMatchObject({ reporting: true, version: '0.45.0', upgrade: { possible: false, reason: 'up-to-date' } });
      const unreleased = manager({ pin: { version: null }, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], summaries: [summary('0.44.0')] });
      expect((await rowOf(unreleased)).upgrade).toEqual({ possible: false, reason: 'no-release', text: `A Google Cloud router is upgraded with the CLI: ${INSTALL}` });
      // Upgraded by the manager since its last report: the registry's version is the one it runs.
      const upgraded = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0', installedAt: new Date(NOW - 1000).toISOString() })], summaries: [summary('0.44.0')] });
      expect(await rowOf(upgraded)).toMatchObject({ version: '0.45.0', upgrade: { possible: false, reason: 'up-to-date' } });
      // Routers 0.40.0 to 0.44.0 have no upgrade answer: said too old from their report, none of them called at each list.
      for (const version of ['0.40.0', '0.44.0', '0.44.3-dev.1']) {
        const old = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version })], summaries: [summary(version)], controller: () => info(version) });
        expect((await rowOf(old)).upgrade).toEqual({ possible: false, reason: 'too-old', text: `Routers before 0.45.0 are upgraded with the CLI: ${INSTALL}` });
        expect(old.actions()).toEqual([]);
      }
      expect([current.actions(), unreleased.actions(), upgraded.actions()]).toEqual([[], [], []]);
    });

    it('asks a reporting router behind the release once, and keeps its answer a minute', async () => {
      let at = NOW;
      const behind = manager({ pin: NEXT, routerVersion: '0.46.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => info('0.45.0', ALLOWED), now: () => at });
      expect(await rowOf(behind)).toMatchObject({ reporting: true, version: '0.45.0', upgrade: { possible: true, to: '0.46.0', last: { state: 'none' } } });
      expect(behind.actions().map((a) => a.payload.action)).toEqual(['router']);
      at = NOW + 59_000;
      expect((await rowOf(behind)).upgrade).toMatchObject({ possible: true });
      expect(behind.actions()).toHaveLength(1);
      at = NOW + 61_000;
      expect((await rowOf(behind)).upgrade).toMatchObject({ possible: true });
      expect(behind.actions()).toHaveLength(2);
    });

    it('keeps a failed answer a minute too: a router that does not answer keeps its row from its report, without a verdict, and is not asked at every list', async () => {
      let at = NOW;
      const silent = manager({ pin: NEXT, routerVersion: '0.46.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => answer(500, { error: 'boom' }), now: () => at });
      const row = await rowOf(silent);
      expect([row.reporting, row.version, row.error]).toEqual([true, '0.45.0', undefined]);
      expect(row).not.toHaveProperty('upgrade');
      expect(silent.actions()).toHaveLength(1);
      at = NOW + 59_000;
      expect(await rowOf(silent)).not.toHaveProperty('upgrade');
      expect(silent.actions()).toHaveLength(1);
      at = NOW + 61_000;
      await rowOf(silent);
      expect(silent.actions()).toHaveLength(2);
    });

    it('makes the verdict from the version the router has just answered, not from its older report', async () => {
      // Upgraded with the CLI since its last report: the row must not offer what the operation would refuse.
      const m = manager({ pin: NEXT, routerVersion: '0.46.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => info('0.46.0', ALLOWED) });
      expect((await rowOf(m)).upgrade).toEqual({ possible: false, reason: 'up-to-date', last: { state: 'none' } });
      // And again from the answer kept.
      expect((await rowOf(m)).upgrade).toEqual({ possible: false, reason: 'up-to-date', last: { state: 'none' } });
      expect(m.actions()).toHaveLength(1);
      const res = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect([res.statusCode, json(res).message]).toEqual([409, `router ${NAME} is up to date: it runs 0.46.0`]);
    });

    it('asks the reporting routers among the calls of the rows of those that do not report, each row with its verdict', async () => {
      const US = 'dmtr-dormeto-dev-us-central1';
      const m = manager({
        pin: NEXT, routerVersion: '0.46.0',
        routers: [gcp({ version: '0.45.0' }), gcp({ name: 'dmtr-us-central1', region: 'us-central1', controller: OTHER, version: '0.45.0' })],
        // europe-west2 reports; us-central1 does not: its row is its `router` answer.
        summaries: [summary('0.45.0')],
        controller: (req) => (req.url.startsWith(OTHER) ? info('0.45.0', { ...ALLOWED, allowed: false }) : info('0.45.0', ALLOWED)),
      });
      const rows = json(await m.api(event('GET', '/api/routers', 'dmt-viewer'))).routers as { name: string; reporting: boolean; upgrade?: unknown; workloads?: number }[];
      const [reporting, silent] = [rows.find((r) => r.name === NAME)!, rows.find((r) => r.name === US)!];
      expect([reporting.reporting, reporting.upgrade]).toEqual([true, { possible: true, to: '0.46.0', last: { state: 'none' } }]);
      expect([silent.reporting, silent.workloads, silent.upgrade]).toEqual([false, 0, {
        possible: false, reason: 'upgrade-not-granted', last: { state: 'none' },
        text: 'This router\'s project has not allowed upgrades from the manager: dormeto gcp routers install --project dormeto-dev --region us-central1 --version 0.46.0 --with upgrades',
      }]);
      // One call a router.
      expect(m.actions().map((a) => [new URL(a.url).origin, a.payload.action]).sort()).toEqual([[CONTROLLER, 'router'], [OTHER, 'router']].sort());
    });

    it('offers the upgrade again where the router\'s answer is read, for a router at the release whose last upgrade to it failed; the list makes no call for it', async () => {
      const lost = { state: 'failed', version: '0.45.0', from: '0.44.0', step: 'health', error: 'the upgrade did not end: ask again', by: 'ops@example.com', startedAt: 1 };
      const m = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => info('0.45.0', { ...ALLOWED, recorded: '0.44.0', last: lost }) });
      expect((await rowOf(m)).upgrade).toEqual({ possible: false, reason: 'up-to-date' });
      expect(m.actions()).toEqual([]);
      expect(json(await m.api(event('GET', `/api/routers/${NAME}`, 'dmt-admin'))).upgrade).toEqual({ possible: true, to: '0.45.0', last: lost });
      const res = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect(res.statusCode).toBe(202);
      expect(m.created).toEqual([['upgrade-router', { account: 'dormeto-dev', region: 'europe-west2', version: '0.45.0' }]]);
    });

    it('does not offer it when the install record names the release (the CLI installed it after the failed upgrade), or the answer does not say: up to date, 409, and the mark cleared', async () => {
      const lost = { state: 'failed', version: '0.45.0', from: '0.44.0', step: 'health', error: 'the upgrade did not end: ask again', by: 'ops@example.com', startedAt: 1 };
      for (const recorded of [{ recorded: '0.45.0' }, {}]) {
        const m = manager({
          pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0', upgradeUnfinished: '0.45.0' })], summaries: [summary('0.45.0')], connect: true,
          controller: () => info('0.45.0', { ...ALLOWED, ...recorded, last: lost }),
        });
        expect(json(await m.api(event('GET', `/api/routers/${NAME}`, 'dmt-admin'))).upgrade).toEqual({ possible: false, reason: 'up-to-date', last: lost });
        expect((await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }))).statusCode).toBe(409);
        // The marked router is asked once by the list, which clears the mark: the record is at the release.
        const marked = manager({
          pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0', upgradeUnfinished: '0.45.0' })], summaries: [summary('0.45.0')], connect: true,
          controller: () => info('0.45.0', { ...ALLOWED, ...recorded, last: lost }),
        });
        expect((await rowOf(marked)).upgrade).toMatchObject({ possible: false, reason: 'up-to-date' });
        expect(marked.actions().map((a) => a.payload.action)).toEqual(['router']);
        expect(marked.registry[0]).not.toHaveProperty('upgradeUnfinished');
      }
    });

    it('asks a reporting router at the release whose record is marked with an unfinished upgrade, offers it in its row, and clears the mark once the router no longer reads it failed', async () => {
      const lost = { state: 'failed', version: '0.45.0', from: '0.44.0', step: 'health', error: 'the upgrade did not end: ask again', startedAt: 1 };
      let last: Record<string, unknown> = lost;
      let at = NOW;
      const m = manager({
        pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0', upgradeUnfinished: '0.45.0' })], summaries: [summary('0.45.0')], connect: true,
        controller: () => info('0.45.0', { ...ALLOWED, recorded: '0.44.0', last }), now: () => at,
      });
      // The Overview's rows never ask: no verdict there until the answer is kept.
      const overview = json(await m.api({ ...event('GET', '/api/workloads', 'dmt-viewer'), queryStringParameters: { routers: '1' } })).routers.find((r: { name: string }) => r.name === NAME);
      expect(overview).not.toHaveProperty('upgrade');
      expect(m.actions()).toEqual([]);
      // The Routers list asks it, as a router behind the release, and keeps the answer a minute.
      expect(await rowOf(m)).toMatchObject({ reporting: true, version: '0.45.0', upgrade: { possible: true, to: '0.45.0', last: lost } });
      expect((await rowOf(m)).upgrade).toMatchObject({ possible: true, to: '0.45.0' });
      expect(m.actions().map((a) => a.payload.action)).toEqual(['router']);
      expect(m.registry[0]).toMatchObject({ upgradeUnfinished: '0.45.0' });
      // Finished since (asked again, or the CLI's install): up to date, the mark cleared, and no call from then on.
      last = { ...lost, state: 'done', step: 'done' };
      at = NOW + 61_000;
      expect((await rowOf(m)).upgrade).toMatchObject({ possible: false, reason: 'up-to-date' });
      expect(m.registry[0]).not.toHaveProperty('upgradeUnfinished');
      expect(m.registry[0]).toMatchObject({ version: '0.45.0', controller: CONTROLLER });
      at = NOW + 122_000;
      expect((await rowOf(m)).upgrade).toEqual({ possible: false, reason: 'up-to-date' });
      expect(m.actions()).toHaveLength(2);

      // A mark of another version, or a router that does not answer: up to date, as without a mark.
      const other = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0', upgradeUnfinished: '0.44.2' })], summaries: [summary('0.45.0')], controller: () => info('0.45.0', ALLOWED) });
      expect((await rowOf(other)).upgrade).toEqual({ possible: false, reason: 'up-to-date' });
      expect(other.actions()).toEqual([]);
      const down = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0', upgradeUnfinished: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => answer(500, { error: 'boom' }) });
      expect((await rowOf(down)).upgrade).toEqual({ possible: false, reason: 'up-to-date' });
      expect((await rowOf(down)).upgrade).toEqual({ possible: false, reason: 'up-to-date' });
      expect(down.actions()).toHaveLength(1);
    });

    it('drops a kept answer older than the registry\'s record: after the manager\'s upgrade the row is up to date at once', async () => {
      let at = NOW;
      const m = manager({ pin: NEXT, routerVersion: '0.46.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => info('0.45.0', ALLOWED), now: () => at });
      expect(await rowOf(m)).toMatchObject({ version: '0.45.0', upgrade: { possible: true, to: '0.46.0' } });
      // The operation ends and writes the version on the record, within the minute the answer is kept.
      at = NOW + 30_000;
      m.registry[0] = { ...m.registry[0]!, version: '0.46.0', installedAt: new Date(at - 1000).toISOString() };
      expect(await rowOf(m)).toMatchObject({ version: '0.46.0', upgrade: { possible: false, reason: 'up-to-date' } });
      expect(m.actions()).toHaveLength(1);
    });

    it('shows who asked for the last upgrade to administrators only', async () => {
      const last = { state: 'done', version: '0.45.0', from: '0.44.0', step: 'done', by: 'admin@example.com', startedAt: 1, endedAt: 2 };
      const { by: _by, ...anonymous } = last;
      const m = manager({ pin: NEXT, routerVersion: '0.46.0', routers: [gcp({ version: '0.45.0' })], controller: () => info('0.45.0', { ...ALLOWED, last }) });
      for (const [groups, shown] of [['dmt-viewer', anonymous], ['dmt-operator', anonymous], ['dmt-admin', last]] as const) {
        expect((await rowOf(m, groups)).upgrade).toEqual({ possible: true, to: '0.46.0', last: shown });
        expect(json(await m.api(event('GET', `/api/routers/${NAME}`, groups))).upgrade).toEqual({ possible: true, to: '0.46.0', last: shown });
      }
      // The same from the answer kept, for a router that reports.
      const reporting = manager({ pin: NEXT, routerVersion: '0.46.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => info('0.45.0', { ...ALLOWED, last }) });
      expect((await rowOf(reporting, 'dmt-admin')).upgrade.last).toEqual(last);
      expect((await rowOf(reporting, 'dmt-viewer')).upgrade.last).toEqual(anonymous);
      expect(reporting.actions()).toHaveLength(1);
    });

    it('leaves the AWS routers\' rows and details as they were: no verdict, no call for it', async () => {
      const m = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.45.0' })], controller: () => info('0.45.0', ALLOWED) });
      const rows = json(await m.api(event('GET', '/api/routers', 'dmt-viewer'))).routers as { name: string; cloud: string }[];
      const aws = rows.filter((r) => r.cloud === 'aws');
      expect(aws.map((r) => r.name)).toEqual(['dmt-dev', 'dmt-test']);
      for (const row of aws) expect(row).not.toHaveProperty('upgrade');
      expect(json(await m.api(event('GET', '/api/routers/dmt-dev', 'dmt-viewer')))).not.toHaveProperty('upgrade');
    });

    it('answers a router\'s details with the verdict in place of the router\'s own upgrade answer', async () => {
      const last = { state: 'failed', version: '0.45.0', from: '0.44.0', step: 'waker', error: 'the revision did not start', by: 'ops@example.com', startedAt: 1, endedAt: 2 };
      const m = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0', { ...ALLOWED, last }) });
      // An administrator reads who asked (`by`); the other roles do not (their test is below).
      const details = json(await m.api(event('GET', `/api/routers/${NAME}`, 'dmt-admin')));
      expect(details.upgrade).toEqual({ possible: true, to: '0.45.0', last });
      expect(details.router.version).toBe('0.44.0');
      const refused = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0', { ...ALLOWED, allowed: false }) });
      expect(json(await refused.api(event('GET', `/api/routers/${NAME}`, 'dmt-viewer'))).upgrade).toEqual(REASONS[2]![2]);
      const old = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0') });
      expect(json(await old.api(event('GET', `/api/routers/${NAME}`, 'dmt-viewer'))).upgrade).toEqual(REASONS[0]![2]);
    });

    it('accepts upgrade-router with 202 when the verdict allows it, read from the router now, with the release\'s version as its input', async () => {
      let at = NOW;
      let upgrade: Record<string, unknown> = ALLOWED;
      const m = manager({ pin: NEXT, routerVersion: '0.46.0', routers: [gcp({ version: '0.45.0' })], summaries: [summary('0.45.0')], controller: () => info('0.45.0', upgrade), now: () => at });
      // The view's answer is kept a minute; the operation asks the router again.
      expect((await rowOf(m)).upgrade).toMatchObject({ possible: true });
      const res = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect([res.statusCode, json(res).operation.id]).toEqual([202, 'op-1']);
      expect(m.created).toEqual([['upgrade-router', { account: 'dormeto-dev', region: 'europe-west2', version: '0.46.0' }]]);
      expect(m.actions().map((a) => a.payload.action)).toEqual(['router', 'router']);
      expect(m.audit.at(-1)).toMatchObject({ action: 'operation-upgrade-router', target: NAME, result: 'started op-1' });
      // What the router says now wins over the minute kept: the grant removed since.
      upgrade = { ...ALLOWED, allowed: false };
      at = NOW + 1000;
      const refused = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect([refused.statusCode, json(refused)]).toEqual([409, { error: 'conflict', message: `This router's project has not allowed upgrades from the manager: ${NEXT_INSTALL} --with upgrades` }]);
      // And the views say it at once.
      expect((await rowOf(m)).upgrade).toMatchObject({ possible: false, reason: 'upgrade-not-granted' });
      expect(m.created).toHaveLength(1);
    });

    it('refuses upgrade-router with 409 conflict and the verdict\'s sentence for each reason, and creates nothing', async () => {
      for (const [, upgrade, verdict] of REASONS) {
        const m = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0', upgrade) });
        const res = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
        expect([res.statusCode, json(res)]).toEqual([409, { error: 'conflict', message: verdict.text }]);
        expect(m.created).toEqual([]);
      }
      const current = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.45.0', ALLOWED) });
      const res = await current.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect([res.statusCode, json(res)]).toEqual([409, { error: 'conflict', message: `router ${NAME} is up to date: it runs 0.45.0` }]);
      // A router too old for the manager's calls: its sentence, without a call.
      const old = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.39.0' })] });
      const refused = await old.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect([refused.statusCode, json(refused).message, old.actions()]).toEqual([409, `Routers before 0.45.0 are upgraded with the CLI: ${INSTALL}`, []]);
      // A router that does not answer: the call's error, nothing created.
      const failing = manager({ pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => answer(500, { error: 'boom' }) });
      const failed = await failing.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect(failed.statusCode).toBe(502);
      expect([...current.created, ...old.created, ...failing.created]).toEqual([]);
    });

    it('keeps the AWS upgrade\'s role and scope: administrators only, a router outside the caller\'s perimeter unknown', async () => {
      const options = { pin: PIN, routerVersion: '0.45.0', routers: [gcp({ version: '0.44.0' })], controller: () => info('0.44.0', ALLOWED) };
      const m = manager(options);
      for (const groups of ['dmt-viewer', 'dmt-operator']) {
        const res = await m.api(event('POST', '/api/operations', groups, { type: 'upgrade-router', router: NAME }));
        expect([res.statusCode, json(res).error]).toEqual([403, 'forbidden']);
      }
      expect([m.created, m.actions()]).toEqual([[], []]);
      const outside = manager({ ...options, visible: (_identity, item) => item.account !== 'dormeto-dev' });
      const res = await outside.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: NAME }));
      expect([res.statusCode, json(res)]).toEqual([404, { error: 'not_found', message: `unknown router: ${NAME}` }]);
      expect([outside.created, outside.actions()]).toEqual([[], []]);
      // The AWS upgrade is as before: its account and region, no version, no router asked.
      const aws = await m.api(event('POST', '/api/operations', 'dmt-admin', { type: 'upgrade-router', router: 'dmt-dev' }));
      expect(aws.statusCode).toBe(202);
      expect([m.created, m.actions(), m.aws]).toEqual([[['upgrade-router', { account: '121014831971', region: 'eu-west-1' }]], [], []]);
    });
  });

  it('pushes each settings write to every Google Cloud router with a controller, as manager-settings with the object written and its ETag; the AWS routers untouched', async () => {
    const m = manager({
      routers: [gcp(), gcp({ name: 'dmtr-us-central1', region: 'us-central1', controller: OTHER }), gcp({ name: 'dmtr-asia-east1', region: 'asia-east1', controller: '' })],
      controller: () => answer(200, { etag: 'stored' }),
    });
    const res = await m.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { hibernate: false }));
    expect(res.statusCode).toBe(200);
    expect(json(res)).toMatchObject({ hibernate: false, note: 'routers apply it at their next check, within 5 minutes' });
    const pushed = m.actions();
    expect(pushed.map((a) => a.url).sort()).toEqual([`${CONTROLLER}/v1/actions`, `${OTHER}/v1/actions`]);
    for (const a of pushed) expect(a.payload).toEqual({ action: 'manager-settings', settings: m.settings.doc, etag: '"5d41402abc4b2a76b9719d911017c592"', refusals: true });
    expect(m.settings.doc).toMatchObject({ workloads: { hibernate: false }, updatedBy: 'ops@example.com' });
    expect(m.aws).toEqual([]);

    expect((await m.api(event('PUT', '/api/settings/types', 'dmt-admin', { types: [{ name: 'api', tags: { kind: 'api' }, settings: { idleMinutes: 30 } }] }))).statusCode).toBe(200);
    expect((await m.api(event('PUT', '/api/settings/waiting-page', 'dmt-admin', { page: { mode: 'template', title: 'Back soon' } }))).statusCode).toBe(200);
    expect((await m.api(event('DELETE', '/api/settings/waiting-page', 'dmt-admin'))).statusCode).toBe(200);
    expect(m.actions().map((a) => a.payload.action)).toEqual(Array(8).fill('manager-settings'));
    expect(m.actions().at(-1)!.payload.settings).toEqual(m.settings.doc);
    expect(m.aws).toEqual([]);
  });

  // Router push design §4.1: a router 0.41.0 stores where to report from the settings it is pushed.
  it('pushes where to report with each settings write, when the manager has the routers\' reports', async () => {
    const m = manager({ reports: true, controller: () => answer(200, { etag: 'stored' }) });
    expect((await m.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { hibernate: false }))).statusCode).toBe(200);
    expect(m.actions().map((a) => a.payload)).toEqual([{ action: 'manager-settings', settings: m.settings.doc, etag: '"5d41402abc4b2a76b9719d911017c592"', events: EVENTS, refusals: true }]);
  });

  it('pushes settings.json and where to report to the routers a connection registers that have a controller; nothing while settings.json was never written', async () => {
    const m = manager({ routers: [], reports: true, connect: true, controller: () => answer(200, { etag: 'stored' }) });
    const viaIam = (body: unknown): ApiEvent => ({
      rawPath: '/iam/discovery/google', requestContext: { http: { method: 'PUT' }, authorizer: { iam: { accountId: '121014831971', userArn: 'arn:aws:iam::121014831971:user/cli', userId: 'AIDAX' } } },
      body: JSON.stringify(body),
    });
    const connect = { ...record, routers: [{ project: 'dormeto-dev', region: 'europe-west2', controller: CONTROLLER, version: '0.41.0' }, { project: 'dormeto-dev', region: 'asia-east1' }] };
    expect((await m.api(viaIam(connect))).statusCode).toBe(200);
    expect(m.actions()).toEqual([]);
    m.settings.doc = { workloads: { hibernate: false } };
    expect((await m.api(viaIam(connect))).statusCode).toBe(200);
    expect(m.actions().map((a) => [a.url, a.payload])).toEqual([[`${CONTROLLER}/v1/actions`, {
      action: 'manager-settings', settings: { workloads: { hibernate: false } }, etag: '"5d41402abc4b2a76b9719d911017c592"', events: EVENTS, refusals: true,
    }]]);
    expect(m.audit.at(-1)).toMatchObject({ action: 'google-connection', result: '2 routers, 1 scope' });
  });

  it('answers a settings write as before when a router refuses the push, and logs it: the router\'s next check pushes them again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = manager({ controller: () => new Response('<html>Forbidden</html>', { status: 403 }) });
    const res = await m.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { hibernate: false }));
    expect([res.statusCode, json(res).hibernate]).toEqual([200, false]);
    expect(m.audit.at(-1)).toMatchObject({ action: 'settings', target: 'workloads', result: 'hibernate off' });
    const logged = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
    expect(logged).toEqual([{ level: 'warn', event: 'ManagerSettingsNotPushed', router: NAME, error: 'the manager\'s accounts can\'t reach the router: dormeto gcp connect --project dormeto-host --profile <profile> --env dev (Google: dmtr-europe-west2-controller-abc123-nw.a.run.app 403: Forbidden)' }]);
  });

  // A router below 0.40.0 can't take them (its refusal would be logged at every write, forever): once upgraded, its first check
  // reports another ETag and the fleet function pushes them (or the watchdog's probe, if it is silent).
  it('pushes a settings write to no router below 0.40.0, and to a dev router of 0.40.0 (0.40.0-dev.1) and one of unknown version', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = manager({
      routers: [
        gcp({ version: '0.39.0' }), gcp({ name: 'dmtr-us-central1', region: 'us-central1', controller: OTHER, version: '0.40.0-dev.1' }),
        gcp({ name: 'dmtr-asia-east1', region: 'asia-east1', controller: 'https://dmtr-asia-east1-controller-abc123-de.a.run.app', version: '' }),
        gcp({ name: 'dmtr-europe-west1', region: 'europe-west1', controller: 'https://dmtr-europe-west1-controller-abc123-ew.a.run.app', version: '0.39.0-dev.3' }),
      ],
      controller: () => answer(200, { etag: 'stored' }),
    });
    expect((await m.api(event('PUT', '/api/settings/workloads', 'dmt-admin', { hibernate: false }))).statusCode).toBe(200);
    expect(m.actions().map((a) => a.url).sort()).toEqual(['https://dmtr-asia-east1-controller-abc123-de.a.run.app/v1/actions', `${OTHER}/v1/actions`]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('renames, tags and sets a workload the CLI onboarded (source cli): nothing refuses it as a Terraform one is', async () => {
    const m = manager({
      controller: (_req, payload) => answer(200, payload.action === 'rename' ? { workloadId: 'demo', name: payload.name }
        : payload.action === 'tag' ? { workloadId: 'demo', tags: payload.tags } : { workloadId: 'demo', settings: payload.settings, source: 'cli' }),
    });
    const rename = await m.api(event('POST', `/api/workloads/${NAME}/demo/rename`, 'dmt-operator', { name: 'Shop' }));
    expect([rename.statusCode, json(rename)]).toEqual([200, { workloadId: 'demo', name: 'Shop' }]);
    const tags = await m.api(event('PUT', `/api/workloads/${NAME}/demo/tags`, 'dmt-admin', { tags: { team: 'shop' } }));
    expect([tags.statusCode, json(tags)]).toEqual([200, { workloadId: 'demo', tags: { team: 'shop' } }]);
    const settings = await m.api(event('PUT', `/api/workloads/${NAME}/demo/settings`, 'dmt-operator', { idleMinutes: 30 }));
    expect(settings.statusCode).toBe(200);
    expect(m.actions().map((a) => a.payload.action)).toEqual(['rename', 'tag', 'settings']);
  });

  // The operations engine offboards a Google Cloud workload (design §8, plan 2): the router's offboarding, then the tag
  // bindings removed, which name the project by its number.
  it('offboards a Google Cloud workload through the operations engine with 202, the project\'s number read as the discovery account; an AWS one\'s as before', async () => {
    const reads: string[][] = [];
    const m = manager({ call: async <T>(sa: string, method: string, url: string) => { reads.push([sa, method, url]); return { name: 'projects/1034397096264', projectId: 'dormeto-dev' } as T; } });
    const offboard = await m.api(event('POST', '/api/operations', 'dmt-operator', { type: 'offboard', router: NAME, workloadId: 'demo' }));
    expect(offboard.statusCode).toBe(202);
    expect(m.created).toEqual([['offboard', { router: NAME, account: 'dormeto-dev', region: 'europe-west2', workloadId: 'demo', projectNumber: '1034397096264' }]]);
    expect(reads).toEqual([['discovery', 'GET', 'https://cloudresourcemanager.googleapis.com/v3/projects/dormeto-dev']]);
    expect(m.actions()).toEqual([]);
    expect((await m.api(event('POST', '/api/operations', 'dmt-operator', { type: 'offboard', router: 'dmt-dev', workloadId: 'demo' }))).statusCode).toBe(202);
    expect(m.created.at(-1)).toEqual(['offboard', { router: 'dmt-dev', account: '121014831971', region: 'eu-west-1', workloadId: 'demo' }]);
    expect(reads).toHaveLength(1);
  });

  // An exclusion's pause is apart in the router (`pauses/<workloadId>#<exclusionId>`) and its lift names it: the operator's
  // pause and resume name none, so lifting one leaves the other (plan 2's review focus 4).
  it('sends an operator\'s pause and resume of a Google Cloud workload without an exclusionId, which the router keeps apart', async () => {
    const m = manager({ controller: (_req, payload) => answer(200, payload.action === 'pause' ? { pause: { scope: 'workload' }, woken: [] } : { resumed: true }) });
    expect((await m.api(event('POST', `/api/workloads/${NAME}/demo/pause`, 'dmt-operator', { reason: 'release' }))).statusCode).toBe(200);
    expect((await m.api(event('POST', `/api/workloads/${NAME}/demo/resume`, 'dmt-operator'))).statusCode).toBe(200);
    expect(m.actions().map((a) => a.payload)).toEqual([
      { action: 'pause', workloadId: 'demo', by: 'ops@example.com', reason: 'release', keepAsleep: false, refusals: true },
      { action: 'resume', workloadId: 'demo', by: 'ops@example.com', refusals: true },
    ]);
  });

  it('gives a Google Cloud router 10 s to answer a list, an AWS one 5 s', async () => {
    vi.useFakeTimers({ now: NOW });
    const slow = (ms: number, value: unknown) => new Promise((resolve) => { setTimeout(() => resolve(value), ms); });
    const api = createApi({
      routers: ROUTERS, invoke: async (router) => slow(7_000, { workloads: [{ workloadId: router.cloud === 'gcp' ? 'g' : 'a', state: 'AWAKE' }] }),
      audit: { write: async () => {}, list: async () => [] }, now: () => NOW, version: '0.1.0',
      operations: { installedRouters: async () => [gcp()], list: async () => [], get: async () => null, create: async () => { throw new Error('none'); } },
    });
    const listed = api(event('GET', '/api/workloads'));
    await vi.advanceTimersByTimeAsync(8_000);
    const body = json(await listed);
    expect(body.workloads.map((w: { router: string; workloadId: string }) => [w.router, w.workloadId])).toEqual([[NAME, 'g']]);
    expect(body.errors).toEqual([{ router: 'dmt-dev', message: 'no answer within 5000 ms' }, { router: 'dmt-test', message: 'no answer within 5000 ms' }]);
  });
});
