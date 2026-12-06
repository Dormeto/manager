// The last run's problems of every target, ok ones included (the review's I2): the standalone scan without the discovery role's
// RDS actions, an idle share unread. A notice above the candidates, a line a problem with its account and region.
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';
import { idleUnread } from '@dormeto/discovery/idle-share';
import RunProblems from '../src/components/RunProblems.vue';
import { runProblemLines } from '../src/discovery';

const RDS = 'RDS instances not listed: the discovery role may not call rds:DescribeDBInstances (apply the access module or the AWS CLI script of this release again)';
const IDLE = 'the idle share of 3 standalone candidates could not be read: ThrottlingException: Rate exceeded';
const mountIt = (targets: unknown[]) => mount(RunProblems, { props: { targets: targets as never }, global: { plugins: [createVuetify({ components, directives })] } });

describe('the last run\'s problems', () => {
  it('says each problem of an ok target with its account and region', () => {
    const w = mountIt([
      { account: '111122223333', region: 'eu-west-1', status: 'ok', rules: 4, problems: [RDS, IDLE] },
      { account: '444455556666', region: 'eu-west-3', status: 'ok', rules: 1 },
      { account: '777788889999', region: 'us-east-1', status: 'error', error: 'AccessDenied', problems: ['not said twice: the failure says it'] },
    ]);
    expect(w.find('[data-test="run-problems"]').exists()).toBe(true);
    expect(w.findAll('[data-test="run-problem"]').map((l) => l.text())).toEqual([`111122223333 · eu-west-1: ${RDS}`, `111122223333 · eu-west-1: ${IDLE}`]);
    expect(w.text()).toContain('The last run read these accounts and regions without all it should:');
  });

  // The review of the idle share's row: an organization-wide refusal is thousands of account-regions saying one thing.
  it('says once a text several targets say, with their count and the first three named', () => {
    const regions = ['eu-west-1', 'eu-west-3', 'us-east-1', 'us-west-2', 'ap-south-1'];
    const w = mountIt([
      ...regions.map((region) => ({ account: '111122223333', region, status: 'ok', rules: 2, problems: [RDS] })),
      { account: '444455556666', region: 'eu-west-1', status: 'ok', rules: 1, problems: [IDLE] },
      { account: '444455556666', region: 'eu-west-3', status: 'ok', rules: 1, problems: [RDS, IDLE] },
    ]);
    expect(w.text()).toContain('The last run read these accounts and regions without all it should:');
    expect(w.findAll('[data-test="run-problem"]').map((l) => l.text())).toEqual([
      `6 accounts and regions (111122223333 · eu-west-1, 111122223333 · eu-west-3, 111122223333 · us-east-1 and 3 more): ${RDS}`,
      // One account's regions are named under it.
      '444455556666 · 2 regions (eu-west-1 and eu-west-3): the idle share of 6 standalone candidates could not be read: ThrottlingException: Rate exceeded',
    ]);
  });

  // What differs from a target to the next is not another problem: the count of an idle share text (summed), and the target's
  // own account in the cloud's error (AWS names the role's ARN).
  it('takes as one text the idle shares unread for one error, their candidates summed, and the account each error names', () => {
    const denied = (account: string) => `AccessDenied: User: arn:aws:sts::${account}:assumed-role/DmtDiscoveryRole/dormeto-discovery is not authorized to perform: cloudwatch:GetMetricData with an explicit deny in a service control policy`;
    const targets = Array.from({ length: 3000 }, (_, i) => {
      const account = String(100000000000 + Math.floor(i / 3));
      return { account, region: ['eu-west-1', 'eu-west-3', 'us-east-1'][i % 3]!, status: 'ok' as const, rules: 4, problems: [idleUnread((i % 7) + 1, denied(account))] };
    });
    const total = targets.reduce((sum, _t, i) => sum + (i % 7) + 1, 0);
    expect(runProblemLines(targets).map((l) => l.text)).toEqual([
      `3,000 accounts and regions (100000000000 · eu-west-1, 100000000000 · eu-west-3, 100000000000 · us-east-1 and 2,997 more): ${idleUnread(total, denied('<account>'))}`,
    ]);
    // One account's regions: its own id stays in the error.
    expect(runProblemLines(targets.slice(0, 3)).map((l) => l.text)).toEqual([
      `100000000000 · 3 regions (eu-west-1, eu-west-3 and us-east-1): ${idleUnread(6, denied('100000000000'))}`,
    ]);
    // Google Cloud's: projects.
    const project = (id: string, n: number) => ({ account: id, region: 'global', status: 'ok' as const, rules: n, problems: [idleUnread(n, `Permission monitoring.timeSeries.list denied on resource projects/${id}`)] });
    expect(runProblemLines([project('shop-dev', 1), project('shop-prod', 4)]).map((l) => l.text)).toEqual([
      `2 projects and regions (shop-dev · global and shop-prod · global): ${idleUnread(5, 'Permission monitoring.timeSeries.list denied on resource projects/<project>')}`,
    ]);
  });

  it('keeps as they read the problems of one target, two batches of one error too, and another error apart', () => {
    const batches = ['the idle share of 3 standalone candidates could not be read: GoogleError: try later', 'the idle share of 2 standalone candidates could not be read: GoogleError: try later'];
    const lines = runProblemLines([
      { account: 'shop-dev', region: 'europe-west1', status: 'ok', rules: 5, problems: batches },
      { account: 'shop-prod', region: 'europe-west1', status: 'ok', rules: 1, problems: [idleUnread(1, 'try later'), idleUnread(2, 'Rate exceeded')] },
      { account: 'shop-test', region: 'europe-west1', status: 'ok', rules: 1, problems: [idleUnread(1, 'try later')] },
    ]);
    expect(lines.map((l) => l.text)).toEqual([
      `shop-dev · europe-west1: ${batches[0]}`,
      `shop-dev · europe-west1: ${batches[1]}`,
      `2 projects and regions (shop-prod · europe-west1 and shop-test · europe-west1): ${idleUnread(2, 'try later')}`,
      `shop-prod · europe-west1: ${idleUnread(2, 'Rate exceeded')}`,
    ]);
    expect(new Set(lines.map((l) => l.key)).size).toBe(4);
  });

  it('shows nothing without a problem', () => {
    expect(mountIt([{ account: '111122223333', region: 'eu-west-1', status: 'ok', rules: 4 }]).find('[data-test="run-problems"]').exists()).toBe(false);
  });
});
