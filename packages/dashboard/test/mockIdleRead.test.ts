// The demo dates an idle share as the API does (`idleReadAt`): a candidate's and a workload's, read by the last run, but in
// one account whose CloudWatch refuses: its regions say so in the run, and its shares are kept ones, read three days before.
import { describe, expect, it } from 'vitest';
import type { Candidate, RunRecord } from '@dormeto/discovery/types';
import { CANDIDATE_STATUSES } from '@dormeto/discovery/types';
import { idleStale, runProblemLines } from '../src/discovery';
import { mockApi } from '../src/mock';
import type { WorkloadSummary } from '../src/types';

const IDLE = /the idle share of (\d+) HTTP candidates? could not be read: AccessDenied: /;

describe('the demo\'s idle shares', () => {
  const candidates = async () => {
    const listed: (Candidate & { idleReadAt?: string })[] = [];
    for (const status of CANDIDATE_STATUSES) listed.push(...(await mockApi(`/discovery/candidates?status=${status}&limit=200`) as { candidates: Candidate[] }).candidates);
    return listed;
  };

  it('gives every candidate with a share the time it was read, by the last run; one without a share, or gone, has none', async () => {
    const { lastRun } = await mockApi('/discovery') as { lastRun: RunRecord };
    const unread = new Set(lastRun.targets.filter((t) => t.problems?.some((p) => IDLE.test(p))).map((t) => `${t.account} ${t.region}`));
    const listed = await candidates();
    const dated = listed.filter((c) => typeof c.idleHours7d === 'number' && !c.goneAt && !(unread.has(`${c.account} ${c.region}`) && !c.kind));
    expect(dated.length).toBeGreaterThan(0);
    expect(dated.filter((c) => !c.idleReadAt || idleStale(c.idleReadAt, lastRun)).map((c) => c.id)).toEqual([]);
    expect(listed.filter((c) => (c.idleHours7d === null || c.goneAt) && 'idleReadAt' in c).map((c) => c.id)).toEqual([]);
  });

  it('has an account whose regions each say their HTTP candidates\' idle share unread, one line in the run\'s problems, its shares older than the run', async () => {
    const { lastRun } = await mockApi('/discovery') as { lastRun: RunRecord };
    const said = lastRun.targets.filter((t) => t.problems?.some((p) => IDLE.test(p)));
    expect(said.length).toBeGreaterThan(1);
    expect([new Set(said.map((t) => t.account)).size, lastRun.status]).toEqual([1, 'ok']);
    const total = said.reduce((sum, t) => sum + Number(IDLE.exec(t.problems!.find((p) => IDLE.test(p))!)![1]), 0);
    const lines = runProblemLines(lastRun.targets).map((l) => l.text).filter((l) => IDLE.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`${said[0]!.account} · ${said.length} regions (`);
    expect(Number(IDLE.exec(lines[0]!)![1])).toBe(total);
    // The candidates the texts count: those of these regions with a share, each a kept one.
    const unread = new Set(said.map((t) => `${t.account} ${t.region}`));
    const kept = (await candidates()).filter((c) => !c.kind && typeof c.idleHours7d === 'number' && !c.goneAt && unread.has(`${c.account} ${c.region}`));
    expect(kept).toHaveLength(total);
    expect(kept.filter((c) => !c.idleReadAt || !idleStale(c.idleReadAt, lastRun)).map((c) => c.id)).toEqual([]);
  });

  it('gives a workload with idle hours the time they were read, on its row and in its view', async () => {
    const { workloads } = await mockApi('/workloads?limit=50&idle=1') as { workloads: WorkloadSummary[] };
    const rows = workloads.filter((w) => typeof w.idleHours7d === 'number');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((w) => !w.idleReadAt).map((w) => w.name)).toEqual([]);
    // A workload of the account whose CloudWatch refuses: its hours are its candidate's kept ones.
    const { lastRun } = await mockApi('/discovery') as { lastRun: RunRecord };
    const kept = new Map((await candidates()).filter((c) => c.workloadId && c.idleReadAt && idleStale(c.idleReadAt, lastRun)).map((c) => [`${c.account} ${c.workloadId}`, c.idleReadAt]));
    const { workloads: all } = await mockApi('/workloads?limit=200&idle=1') as { workloads: WorkloadSummary[] };
    const stale = all.filter((w) => typeof w.idleHours7d === 'number' && idleStale(w.idleReadAt, lastRun));
    expect(stale.length).toBeGreaterThan(0);
    expect(stale.map((w) => [w.name, w.idleReadAt])).toEqual(all.filter((w) => kept.has(`${w.account} ${w.workloadId}`)).map((w) => [w.name, kept.get(`${w.account} ${w.workloadId}`)]));
    const detail = await mockApi(`/workloads/${rows[0]!.router}/${rows[0]!.workloadId}`) as { idleReadAt?: string };
    expect(detail.idleReadAt).toBe(rows[0]!.idleReadAt);
  });
});
