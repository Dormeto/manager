// The demo dates an idle share as the API does (`idleReadAt`): a candidate's and a workload's, read by the last run.
import { describe, expect, it } from 'vitest';
import type { Candidate, RunRecord } from '@dormeto/discovery/types';
import { idleStale } from '../src/discovery';
import { mockApi } from '../src/mock';
import type { WorkloadSummary } from '../src/types';

describe('the demo\'s idle shares', () => {
  it('gives every candidate with a share the time it was read, by the last run; one without a share, or gone, has none', async () => {
    const { lastRun } = await mockApi('/discovery') as { lastRun: RunRecord };
    const listed: (Candidate & { idleReadAt?: string })[] = [];
    for (const status of ['pending-onboarding', 'managed', 'ineligible', 'gone']) {
      listed.push(...(await mockApi(`/discovery/candidates?status=${status}&limit=200`) as { candidates: Candidate[] }).candidates);
    }
    const dated = listed.filter((c) => typeof c.idleHours7d === 'number' && !c.goneAt);
    expect(dated.length).toBeGreaterThan(0);
    expect(dated.filter((c) => !c.idleReadAt || idleStale(c.idleReadAt, lastRun)).map((c) => c.id)).toEqual([]);
    expect(listed.filter((c) => (c.idleHours7d === null || c.goneAt) && 'idleReadAt' in c).map((c) => c.id)).toEqual([]);
  });

  it('gives a workload with idle hours the time they were read, on its row and in its view', async () => {
    const { workloads } = await mockApi('/workloads?limit=50&idle=1') as { workloads: WorkloadSummary[] };
    const rows = workloads.filter((w) => typeof w.idleHours7d === 'number');
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((w) => !w.idleReadAt).map((w) => w.name)).toEqual([]);
    const detail = await mockApi(`/workloads/${rows[0]!.router}/${rows[0]!.workloadId}`) as { idleReadAt?: string };
    expect(detail.idleReadAt).toBe(rows[0]!.idleReadAt);
  });
});
