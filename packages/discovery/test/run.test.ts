import { describe, expect, it } from 'vitest';
import { idleReadAtOf, keptShare } from '../src/idle-share.js';
import { finalizeRun, planRun, runDiscovery, scanAccount } from '../src/run.js';
import { A, B, C, config, filter, rule } from './fixtures.js';
import { HOUR, setup } from './run-fakes.js';

const AB = config({ filters: [filter('ab', [{ accountIds: [A.id, B.id] }])] });

describe('runDiscovery', () => {
  it('scans the pairs of the perimeter with one AssumeRole per account, and records the run', async () => {
    const s = setup({ cfg: AB });
    await s.ready;
    const run = await runDiscovery(s.deps, { source: 'manual', by: 'ops@example.com' });
    expect(s.assumed.sort()).toEqual([A.id, B.id]);
    expect(s.scanned.sort()).toEqual([`${A.id}/eu-west-1`, `${A.id}/eu-west-3`, `${B.id}/eu-west-1`, `${B.id}/eu-west-3`]);
    expect(run).toMatchObject({ trigger: 'manual', by: 'ops@example.com', status: 'ok', counts: { 'pending-onboarding': 4 } });
    expect(run.skipped).toEqual([{ reason: 'no filter includes this account', accounts: 1, pairs: 2 }]);
    expect(run.targets.map((t) => t.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect((await s.store.lastRun())!.startedAt).toBe(run.startedAt);
    expect((await s.store.listCandidates()).length).toBe(4);
    expect((await s.store.getInventory())!.accounts.length).toBe(3);
  });

  it('deletes the rule candidates of earlier versions that now belong to a target group candidate, without any gone', async () => {
    const s = setup({ cfg: config({ regions: ['eu-west-1'], filters: [filter('a', [{ accountIds: [A.id] }])] }) });
    await s.ready;
    const ruleRef = (id: string) => ({ id, listener: 'HTTPS:443', priority: '10', conditions: 'host shop.example.com', hosts: ['shop.example.com'], managed: false });
    s.deps.scan = async (_c, where) => [rule({ id: `tg-${where.account}`, account: where.account, region: where.region, rules: [ruleRef('rule-old'), ruleRef('rule-other')] })];
    await s.store.putCandidates([{
      ...rule({ id: 'rule-old', account: A.id, region: 'eu-west-1', rules: [] }), accountName: 'tools', ouPath: A.ouPath, scope: 'in', scopeReason: 'in',
      status: 'pending-onboarding', statusReason: 'eligible', firstSeenAt: '2026-10-03T12:00:00.000Z', lastSeenAt: '2026-10-03T12:00:00.000Z', history: [],
    }]);
    const run = await runDiscovery(s.deps, { source: 'manual' });
    expect((await s.store.listCandidates()).map((c) => [c.id, c.status])).toEqual([[`tg-${A.id}`, 'pending-onboarding']]);
    expect(run.counts).toEqual({ 'pending-onboarding': 1 });
  });

  it('carries the dismissal, first seen date and history of merged rule candidates into their target group candidate', async () => {
    const s = setup({ cfg: config({ regions: ['eu-west-1'], filters: [filter('a', [{ accountIds: [A.id] }])] }) });
    await s.ready;
    const ruleRef = (id: string) => ({ id, listener: 'HTTPS:443', priority: '10', conditions: 'host shop.example.com', hosts: ['shop.example.com'], managed: false });
    s.deps.scan = async (_c, where) => [rule({ id: `tg-${where.account}`, account: where.account, region: where.region, rules: [ruleRef('rule-a'), ruleRef('rule-b')] })];
    const stored = (id: string, firstSeenAt: string, extra: object) => ({
      ...rule({ id, account: A.id, region: 'eu-west-1', rules: [] }), accountName: 'tools', ouPath: A.ouPath, scope: 'in' as const, scopeReason: 'in',
      status: 'ineligible' as const, statusReason: 'target group shared by 2 rules', firstSeenAt, lastSeenAt: firstSeenAt,
      history: [{ at: firstSeenAt, status: 'ineligible' as const, reason: 'target group shared by 2 rules' }], ...extra,
    });
    await s.store.putCandidates([
      stored('rule-a', '2026-10-02T12:00:00.000Z', {}),
      stored('rule-b', '2026-10-01T12:00:00.000Z', { dismissed: { by: 'ops@example.com', at: '2026-10-03T12:00:00.000Z', note: 'legacy' } }),
    ]);
    await runDiscovery(s.deps, { source: 'manual' });
    const [merged] = await s.store.listCandidates();
    expect([merged!.id, merged!.status, merged!.firstSeenAt, merged!.dismissed?.note]).toEqual([`tg-${A.id}`, 'dismissed', '2026-10-01T12:00:00.000Z', 'legacy']);
    expect(merged!.history.map((h) => h.status)).toEqual(['ineligible', 'ineligible', 'dismissed']);
  });

  it('never assumes a role in a globally excluded account', async () => {
    const s = setup({ cfg: { ...AB, globalExcludes: [{ accountIds: [B.id] }] } });
    await s.ready;
    await runDiscovery(s.deps, { source: 'manual' });
    expect(s.assumed).toEqual([A.id]);
  });

  it('never assumes a role in an account whose only included regions are globally excluded', async () => {
    const s = setup({ cfg: config({ globalExcludes: [{ regions: ['eu-west-3'] }], filters: [filter('ab', [{ accountIds: [A.id] }, { accountIds: [B.id], regions: ['eu-west-3'] }])] }) });
    await s.ready;
    await runDiscovery(s.deps, { source: 'manual' });
    expect(s.assumed).toEqual([A.id]);
  });

  it('reports every pair of an account without the role, and leaves its known candidates untouched', async () => {
    const s = setup({ cfg: AB });
    await s.ready;
    await runDiscovery(s.deps, { source: 'manual' });
    const before = (await s.store.listCandidates()).find((c) => c.account === B.id)!;
    s.advance(HOUR);
    s.deps.assumeRole = async (account) => {
      if (account === B.id) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      return { account };
    };
    const run = await runDiscovery(s.deps, { source: 'manual' });
    expect(run.status).toBe('partial');
    expect(run.targets.filter((t) => t.account === B.id).map((t) => [t.region, t.status, t.error])).toEqual([
      ['eu-west-1', 'error', 'no access: deploy DmtDiscoveryRole to this account'],
      ['eu-west-3', 'error', 'no access: deploy DmtDiscoveryRole to this account'],
    ]);
    expect((await s.store.listCandidates()).find((c) => c.id === before.id)).toEqual(before);
  });

  it('keeps candidates of an account without the role untouched with regions ["*"] too', async () => {
    const s = setup({ cfg: { ...AB, regions: ['*'] } });
    await s.ready;
    await runDiscovery(s.deps, { source: 'manual' });
    const before = await s.store.listCandidates();
    s.advance(HOUR);
    s.deps.assumeRole = async (account) => {
      if (account === B.id) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
      return { account };
    };
    const run = await runDiscovery(s.deps, { source: 'manual' });
    expect(run.targets.filter((t) => t.account === B.id && t.status === 'error').length).toBeGreaterThan(0);
    const after = await s.store.listCandidates();
    expect(after.filter((c) => c.account === B.id)).toEqual(before.filter((c) => c.account === B.id));
  });

  it('records a failing scan on its pair only; the run is partial', async () => {
    const s = setup({ cfg: AB, failScan: [`${A.id}/eu-west-3`] });
    await s.ready;
    const run = await runDiscovery(s.deps, { source: 'manual' });
    expect(run.status).toBe('partial');
    expect(run.targets.find((t) => t.account === A.id && t.region === 'eu-west-3')).toMatchObject({ status: 'error', error: 'Throttling: Rate exceeded' });
    expect(run.targets.filter((t) => t.status === 'ok').length).toBe(3);
  });

  // B9 (cloud duplication design §4): a region whose CloudWatch fails keeps its candidates' stored idle share and is scanned.
  it('gives a region\'s scan the account\'s stored idle shares, read once and only when a scan asks for them', async () => {
    const s = setup({ cfg: config({ regions: ['eu-west-1', 'eu-west-3'], filters: [filter('a', [{ accountIds: [A.id] }])] }) });
    await s.ready;
    await s.store.putCandidates([{
      ...rule({ id: `rule-${A.id}-eu-west-1`, account: A.id, region: 'eu-west-1', idleHours7d: 42, requests7d: 7 }), accountName: 'tools', ouPath: A.ouPath, scope: 'in', scopeReason: 'in',
      status: 'pending-onboarding', statusReason: 'eligible', firstSeenAt: '2026-10-03T12:00:00.000Z', lastSeenAt: '2026-10-03T12:00:00.000Z', history: [],
    }]);
    const reads: string[] = [];
    const accountCandidates = s.store.accountCandidates.bind(s.store);
    s.deps.store = { ...s.store, accountCandidates: (account: string) => { reads.push(account); return accountCandidates(account); } };
    // The region whose CloudWatch failed gives its candidate the share stored; the other reads its own.
    s.deps.scan = async (_c, where, options) => {
      const id = `rule-${where.account}-${where.region}`;
      const kept = where.region === 'eu-west-1' ? (await options!.storedIdle()).get(id) : { idleHours7d: 168, requests7d: 0 };
      return [rule({ id, account: where.account, region: where.region, ...kept })];
    };
    const run = await runDiscovery(s.deps, { source: 'manual' });
    expect([run.status, run.targets.map((t) => t.status)]).toEqual(['ok', ['ok', 'ok']]);
    const after = Object.fromEntries((await s.store.listCandidates()).map((c) => [c.region, [c.idleHours7d, c.requests7d]]));
    expect(after).toEqual({ 'eu-west-1': [42, 7], 'eu-west-3': [168, 0] });
    // Once for the shares, once for the candidates the step writes.
    expect(reads).toEqual([A.id, A.id]);
    reads.length = 0;
    s.deps.scan = async (_c, where) => [rule({ id: `rule-${where.account}-${where.region}`, account: where.account, region: where.region })];
    await runDiscovery(s.deps, { source: 'manual' });
    expect(reads).toEqual([A.id]);
  });

  it('fails the pair with the store\'s error when the stored idle shares a scan asks for can\'t be read; the run is partial', async () => {
    const s = setup({ cfg: config({ regions: ['eu-west-1', 'eu-west-3'], filters: [filter('a', [{ accountIds: [A.id] }])] }) });
    await s.ready;
    const accountCandidates = s.store.accountCandidates.bind(s.store);
    let reads = 0;
    s.deps.store = {
      ...s.store,
      accountCandidates: (account: string) => (++reads === 1
        ? Promise.reject(Object.assign(new Error('Throughput exceeds the current capacity of your table'), { name: 'ProvisionedThroughputExceededException' }))
        : accountCandidates(account)),
    };
    // eu-west-1's CloudWatch fails: its scan asks for the shares, as scanRegion does; eu-west-3's answers.
    s.deps.scan = async (_c, where, options) => {
      const kept = where.region === 'eu-west-1' ? (await options!.storedIdle()).get(`rule-${where.account}-${where.region}`) : undefined;
      return [rule({ id: `rule-${where.account}-${where.region}`, account: where.account, region: where.region, ...kept })];
    };
    const run = await runDiscovery(s.deps, { source: 'manual' });
    expect(run.status).toBe('partial');
    expect(run.targets.map((t) => [t.region, t.status, t.error])).toEqual([
      ['eu-west-1', 'error', 'ProvisionedThroughputExceededException: Throughput exceeds the current capacity of your table'], ['eu-west-3', 'ok', undefined],
    ]);
  });

  // The backlog's row after B9: a refusal that lasts is said on the run's region, and the kept share says when it was read.
  it('says on a region the idle shares its scan could not read, the run still ok, and dates the kept share by the region\'s last scan, written once', async () => {
    const s = setup({ cfg: config({ regions: ['eu-west-1', 'eu-west-3'], filters: [filter('a', [{ accountIds: [A.id] }])] }) });
    await s.ready;
    const PROBLEM = 'the idle share of 1 HTTP candidate could not be read: AccessDenied: not authorized to perform: cloudwatch:GetMetricData';
    let failing = false;
    // eu-west-1's CloudWatch fails while `failing`: its scan says it and asks for the shares, as scanRegion does.
    s.deps.scan = async (_c, where, options) => {
      const id = `rule-${where.account}-${where.region}`;
      if (!failing || where.region !== 'eu-west-1') return [rule({ id, account: where.account, region: where.region, idleHours7d: 100, requests7d: 9 })];
      options!.onProblems?.([PROBLEM]);
      return [rule({ id, account: where.account, region: where.region, idleHours7d: null, requests7d: null, ...(await options!.storedIdle()).get(id) })];
    };
    const first = await runDiscovery(s.deps, { source: 'manual' });
    expect(first.targets.map((t) => t.problems)).toEqual([undefined, undefined]);
    const stored = async () => Object.fromEntries((await s.store.listCandidates()).map((c) => [c.region, c]));
    expect('idleReadAt' in (await stored())['eu-west-1']!).toBe(false);

    failing = true;
    s.advance(24 * HOUR);
    const second = await runDiscovery(s.deps, { source: 'manual' });
    expect([second.status, second.targets]).toEqual(['ok', [
      { account: A.id, region: 'eu-west-1', status: 'ok', ms: 0, rules: 1, problems: [PROBLEM] },
      { account: A.id, region: 'eu-west-3', status: 'ok', ms: 0, rules: 1 },
    ]]);
    // Read by the first run's scan of the region: its time in the account's scan state then.
    const kept = (await stored())['eu-west-1']!;
    expect([kept.idleHours7d, kept.requests7d, kept.idleReadAt]).toEqual([100, 9, first.startedAt]);
    expect('idleReadAt' in (await stored())['eu-west-3']!).toBe(false);

    // Still failing: the share keeps its time, and nothing is written again.
    s.advance(24 * HOUR);
    const third = await planRun(s.deps, { source: 'manual' });
    expect(await scanAccount(s.deps, { runId: third.runId, account: A.id })).toEqual({ account: A.id, ok: true, written: 0 });
    expect((await finalizeRun(s.deps, third)).targets[0]!.problems).toEqual([PROBLEM]);
    expect((await stored())['eu-west-1']!.idleReadAt).toBe(first.startedAt);

    // CloudWatch answers again: the share is this scan's, its own time gone.
    failing = false;
    s.advance(24 * HOUR);
    const fourth = await runDiscovery(s.deps, { source: 'manual' });
    expect(fourth.targets.map((t) => t.problems)).toEqual([undefined, undefined]);
    expect('idleReadAt' in (await stored())['eu-west-1']!).toBe(false);
  });

  // The review of the row: a candidate gone holds no share its region's scans read, so the scan that finds it again while
  // CloudWatch fails must not date its stored share.
  it('gives a candidate gone, then back while CloudWatch fails, the time its share was read before it went; none when no scan stored it, and the failing scans date none', async () => {
    const s = setup({ cfg: config({ regions: ['eu-west-1'], filters: [filter('a', [{ accountIds: [A.id] }])] }) });
    await s.ready;
    const id = `rule-${A.id}-eu-west-1`;
    let found: 'read' | 'absent' | 'unread' = 'read';
    s.deps.scan = async (_c, where, options) => {
      if (found === 'absent') return [];
      if (found === 'read') return [rule({ id, account: where.account, region: where.region, idleHours7d: 100, requests7d: 9 })];
      options!.onProblems?.(['the idle share of 1 HTTP candidate could not be read: ThrottlingException: Rate exceeded']);
      return [rule({ id, account: where.account, region: where.region, ...keptShare((await options!.storedIdle()).get(id)) })];
    };
    const stored = async () => (await s.store.accountCandidates(A.id))[0]!;
    const dated = async () => idleReadAtOf(await stored(), await s.store.getAccountScan(A.id));
    const next = async (now: typeof found) => {
      found = now;
      s.advance(24 * HOUR);
      const run = await planRun(s.deps, { source: 'manual' });
      const { written } = await scanAccount(s.deps, { runId: run.runId, account: A.id });
      await finalizeRun(s.deps, run);
      return written;
    };
    const first = await runDiscovery(s.deps, { source: 'manual' });
    // Gone: written for it, with the time of the scan that read its share.
    expect([await next('absent'), (await stored()).status, (await stored()).idleReadAt]).toEqual([1, 'gone', first.startedAt]);
    expect([await next('unread'), (await stored()).status, (await stored()).idleHours7d, (await stored()).idleReadAt, await dated()]).toEqual([1, 'pending-onboarding', 100, first.startedAt, first.startedAt]);
    expect([await next('unread'), await dated()]).toEqual([0, first.startedAt]);

    // Gone under 0.28.0 or earlier, which stored no time: its share comes back undated, and stays so while CloudWatch fails.
    const { idleReadAt: _t, status: _s, ...old } = await stored();
    await s.store.putCandidates([{ ...old, status: 'gone', statusReason: 'not found in the last scan', goneAt: first.startedAt }] as never);
    expect([await next('unread'), (await stored()).status, (await stored()).idleHours7d, (await stored()).idleUndated, 'idleReadAt' in (await stored()), await dated()]).toEqual([1, 'pending-onboarding', 100, true, false, undefined]);
    expect([await next('unread'), (await stored()).idleUndated, await dated()]).toEqual([0, true, undefined]);
    // CloudWatch answers: the share is the scan's, which dates it.
    expect([await next('read'), 'idleUndated' in (await stored()), await dated()]).toEqual([1, false, (await s.store.getAccountScan(A.id))!.regions['eu-west-1']!.scannedAt]);
  });

  it('scans at most 8 pairs at a time', async () => {
    const regions = Array.from({ length: 20 }, (_, i) => `eu-test-${i + 1}`);
    const s = setup({ cfg: config({ regions, filters: [filter('a', [{ accountIds: [A.id] }])] }), delayMs: 5 });
    await s.ready;
    await runDiscovery(s.deps, { source: 'manual' });
    expect(s.scanned.length).toBe(20);
    expect(s.flight()).toBe(8);
  });

  it('uses the enabled regions of each account with regions ["*"]', async () => {
    const s = setup({ cfg: config({ regions: ['*'], filters: [filter('a', [{ accountIds: [A.id] }])] }), regions: ['us-east-1'] });
    await s.ready;
    await runDiscovery(s.deps, { source: 'manual' });
    expect(s.scanned).toEqual([`${A.id}/us-east-1`]);
  });

  it('skips a scheduled run before the refresh period, unless the last run failed; a manual run always runs', async () => {
    const s = setup({ cfg: AB });
    await s.ready;
    await runDiscovery(s.deps, { source: 'schedule' });
    s.advance(HOUR);
    const skipped = await runDiscovery(s.deps, { source: 'schedule' });
    expect([skipped.status, skipped.skippedReason]).toEqual(['skipped', 'not due']);
    expect((await s.store.lastRun())!.startedAt).not.toBe(skipped.startedAt);
    expect((await runDiscovery(s.deps, { source: 'manual' })).status).toBe('ok');
    s.advance(24 * HOUR);
    expect((await runDiscovery(s.deps, { source: 'schedule' })).status).toBe('ok');
  });

  it('skips a run while another holds the lock, recording it for a manual run only', async () => {
    const s = setup({ cfg: AB });
    await s.ready;
    await s.store.acquireLock('other');
    const manual = await runDiscovery(s.deps, { source: 'manual' });
    expect([manual.status, manual.skippedReason]).toEqual(['skipped', 'another run is in progress']);
    expect(s.scanned).toEqual([]);
    expect((await s.store.lastRun())!.skippedReason).toBe('another run is in progress');
  });

  it('records a failed run and releases the lock when the organization cannot be read', async () => {
    const s = setup({ cfg: AB });
    await s.ready;
    s.deps.organizations = { ...s.org.port, listRoots: async () => { throw Object.assign(new Error('no delegation'), { name: 'AccessDeniedException' }); } };
    const run = await runDiscovery(s.deps, { source: 'manual' });
    // Explained (packaging design §3): organization mode needs the delegation policy.
    expect([run.status, run.error]).toEqual(['failed', 'organization access missing: the delegation policy of the management account (see the Organization access page)']);
    expect(await s.store.acquireLock('next')).toBe(true);
  });

  it('scans only the manager account in single-account mode, without calling Organizations', async () => {
    const s = setup({ cfg: config({ mode: 'account', filters: [filter('all', [{}])] }) });
    await s.ready;
    await runDiscovery(s.deps, { source: 'manual' });
    expect(s.org.calls).toEqual([]);
    expect(s.assumed).toEqual([A.id]);
  });

  it('uses the default mode when no configuration is saved: account reads the manager account only, organization the organization', async () => {
    const account = setup();
    await runDiscovery({ ...account.deps, defaultMode: 'account' }, { source: 'manual' });
    expect(account.org.calls).toEqual([]);
    expect((await account.store.getInventory())!.accounts.map((a) => a.id)).toEqual([A.id]);
    const organization = setup();
    await runDiscovery(organization.deps, { source: 'manual' });
    expect(organization.org.calls).not.toEqual([]);
    expect((await organization.store.getInventory())!.accounts.length).toBe(3);
  });

  it('reads account tags only when a criterion uses them, and records the lint of the run', async () => {
    const s = setup({ cfg: config({ filters: [filter('dev', [{ accountTags: { env: ['dev'] } }, { hosts: ['*.example.org'] }])] }) });
    await s.ready;
    const run = await runDiscovery(s.deps, { source: 'manual' });
    expect(s.org.calls.some((c) => c.startsWith('tags'))).toBe(true);
    expect(s.assumed.sort()).toEqual([A.id, B.id, C.id].sort());
    expect(run.lint.map((f) => [f.code, f.include])).toEqual([['include-matches-nothing', 2]]);
  });
});
