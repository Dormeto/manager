import { beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';
import WorkloadView from '../src/views/WorkloadView.vue';
import IdleWindowCard from '../src/components/IdleWindowCard.vue';
import RequestHeatmap from '../src/components/RequestHeatmap.vue';
import WorkloadSettingsDialog from '../src/components/WorkloadSettingsDialog.vue';
import DescriptionCard from '../src/components/DescriptionCard.vue';
import ScheduleDialog from '../src/components/ScheduleDialog.vue';
import { useSession } from '../src/stores/session';
import { api } from '../src/api';
import StateBar from '../src/components/StateBar.vue';
import { barSavings } from '../src/costs';
import { exactTime } from '../src/format';
import { cloudWords } from '../src/cloud-words';

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
// Awake for 35 minutes; the run last written 5 minutes ago (a nap request at the last idle check: no state change).
const status = {
  workloadId: '5cdfbf844b925bf8', name: 'ligoj-ui-prod', url: null, router: { version: '0.23.2', build: 'b' }, state: 'AWAKE',
  updatedAt: minutesAgo(5), awakeSince: minutesAgo(35), wakeStartedAt: minutesAgo(36), failedAt: null, wakeCount: 2, holders: 0, pendingWake: false,
  pauses: [], drift: [], lastRequestAt: minutesAgo(40), nap: { eligibleAt: minutesAgo(1), latestAt: minutesAgo(0), inSeconds: 0 }, route: 'app', rules: [], issues: [],
  backends: [], ignoredTargets: [], recommendations: [], targets: [], settings: { waitSeconds: 60, idleMinutes: 30, drainSeconds: 30, wakeTimeoutSeconds: 300, maxHolders: 100 },
  stats: null, ipLists: [], wakeMode: 'any', wakeRules: [], noWakeRules: [],
};
let current: Record<string, unknown> = status;
// The refusal of a description's PUT, when set.
let descriptionRefusal = '';
vi.mock('../src/api', () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/description') && descriptionRefusal) throw new Error(descriptionRefusal);
    if (path === '/operations') return { operation: { id: 'op-9' } };
    return structuredClone(current);
  }),
}));
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Object.defineProperty(window, 'visualViewport', {
  configurable: true,
  value: { width: 1280, height: 800, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
});

async function mountView(role: 'admin' | 'operator' | 'viewer' | 'member' = 'viewer') {
  setActivePinia(createPinia());
  useSession().role = role;
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads/:router/:id', component: WorkloadView }] });
  await router.push('/workloads/dmtr-dev/5cdfbf844b925bf8');
  const wrapper = mount(WorkloadView, { props: { router: 'dmtr-dev', id: '5cdfbf844b925bf8' }, attachTo: document.body, global: { plugins: [createVuetify({ components, directives }), router] } });
  await flushPromises();
  return wrapper;
}
const ACTIONS = ['Pause', 'Resume', 'Exclude', 'Offboard', 'Nap', 'Wake'];

describe('Workload view', () => {
  it('tells its header\'s bar when its idle hours were read, when the API says so', async () => {
    current = { ...status, idleHours7d: 150, requests7d: 12, idleReadAt: '2026-10-01T12:00:00.000Z' };
    const dated = await mountView();
    expect(dated.find('[data-test="header"]').findComponent(StateBar).props('idleRead')).toContain(`(${exactTime('2026-10-01T12:00:00.000Z')}).`);
    dated.unmount();
    current = { ...status, idleHours7d: 150, requests7d: 12 };
    const plain = await mountView();
    expect(plain.find('[data-test="header"]').findComponent(StateBar).props('idleRead')).toBeNull();
    plain.unmount();
    current = status;
  });

  it('gives each backend and target its id, ARN and service in a tooltip (user request)', async () => {
    current = {
      ...status, account: '111122223333', region: 'eu-west-3',
      backends: [{ kind: 'ecs', id: 'arn:aws:ecs:eu-west-3:111122223333:service/main/shop', status: 'running' }, { kind: 'rds-instance', id: 'shop-db', status: 'running', companion: true }],
      targets: [{ id: '10.0.1.12', state: 'healthy' }],
      costs: {
        baseline: { kind: 'always' }, from: '2026-09-09T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', napAt: '2026-10-09T04:51:00.000Z', savedShare: 0.9,
        items: [{ item: { kind: 'rds', class: 'db.t4g.micro', engine: 'postgres', multiAz: false }, hourly: 0.017 }], saved: { usd: 3.2, hours: 600, unpricedHours: 0 },
      },
    };
    const wrapper = await mountView();
    const tip = async (el: { trigger: (e: string) => Promise<void> }) => {
      await el.trigger('mouseenter');
      await flushPromises();
      await new Promise((r) => setTimeout(r, 300));
      return [...document.querySelectorAll('.v-tooltip .resource')].map((t) => t.textContent).join(' | ');
    };
    const [, database] = wrapper.findAll('[data-test="backend"]');
    expect(await tip(database!)).toMatch(/Idshop-db.*ARNarn:aws:rds:eu-west-3:111122223333:db:shop-db.*ServiceAmazon RDS.*Base cost\$0\.017 an hour · \$12\.4 a month.*Savedabout \$11\.2 a month/);
    // R9.5: Spot at Spot prices; no discount set, none said.
    expect(document.body.textContent).toContain('Spot at Spot prices');
    expect(document.body.textContent).not.toContain('after discounts');
    expect(wrapper.find('[data-test="header"]').findComponent(StateBar).props('savings')).toEqual(barSavings(current.costs as never));
    expect(await tip(wrapper.find('[data-test="target"]'))).toMatch(/Id10\.0\.1\.12.*ARN—.*ServiceAmazon ECS task/);
    wrapper.unmount();
    current = status;
  });

  it('shows a Kubernetes backend: its owner, cluster, recorded replicas, KEDA and switch; its cluster\'s ARN, and the Kubernetes assumptions of its cost (R10.5)', async () => {
    current = {
      ...status, account: '111122223333', region: 'eu-west-1',
      backends: [{ kind: 'k8s', id: 'eks-demo/demo/Deployment/web', status: 'running', cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, replicas: 2, keda: true, switch: 'ingress' }],
      costs: {
        baseline: { kind: 'always' }, from: '2026-09-09T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', napAt: '2026-10-09T04:51:00.000Z', savedShare: 0.9, saved: { usd: 3.2, hours: 600, unpricedHours: 0 },
        items: [{ item: { kind: 'k8s-pods', count: 2, cpu: 0.25, memoryGb: 0.5, nodeType: 'm5.large', os: 'Linux', autoscaled: true, allocatable: { cpu: 1.93, memoryGb: 6.886 } }, hourly: 0.0277 }],
      },
    };
    const wrapper = await mountView();
    const row = wrapper.find('[data-test="backend"]');
    expect(row.text()).toContain('Deployment demo/web');
    expect(row.text()).toContain('Kubernetes workload · cluster eks-demo');
    expect(row.text()).toContain('2 replicas · KEDA · Dormeto\'s Ingress in the group');
    await row.trigger('mouseenter');
    await flushPromises();
    await new Promise((r) => setTimeout(r, 300));
    const tip = [...document.querySelectorAll('.v-tooltip')].map((t) => t.textContent).join(' | ');
    expect(tip).toContain('arn:aws:eks:eu-west-1:111122223333:cluster/eks-demo');
    expect(tip).toContain('Amazon EKS');
    expect(tip).toContain('the pods\' share of their nodes, where an autoscaler removes the nodes they free; the EKS control plane and the nodes\' DaemonSets keep running');
    wrapper.unmount();
    current = status;
  });

  // At a phone's width the details beside the state crushed the owner's name and clipped the state chip (read on dev).
  it('a backend\'s details go in its subtitle, wrapped, its state alone on its right', async () => {
    current = {
      ...status, account: '111122223333', region: 'eu-west-1',
      backends: [
        { kind: 'k8s', id: 'eks-demo/demo/Deployment/web', status: 'stopped', cluster: 'eks-demo', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, replicas: 1, keda: false, switch: 'ingress' },
        { kind: 'asg', id: 'shop-asg', status: 'running', min: 0, desired: 1, max: 2 },
      ],
    };
    const wrapper = await mountView();
    const [k8s, asg] = wrapper.findAll('[data-test="backend"]');
    expect(k8s!.find('.v-list-item-subtitle').text()).toBe('Kubernetes workload · cluster eks-demo · 1 replica · Dormeto\'s Ingress in the group');
    expect(k8s!.find('.v-list-item-subtitle').classes()).toContain('text-wrap');
    // Its state as its icon alone (tables design §3): the word its name, no text beside it.
    expect(k8s!.find('.v-list-item__append').text()).toBe('');
    expect(k8s!.find('.v-list-item__append [data-test="status-mark"]').attributes()).toMatchObject({ 'aria-label': 'stopped', tabindex: '0', class: expect.stringContaining('text-info') });
    expect(asg!.find('.v-list-item-subtitle').text()).toBe('Auto Scaling group · min 0 · desired 1 · max 2');
    expect(asg!.find('.v-list-item__append').text()).toBe('');
    expect(asg!.find('.v-list-item__append [data-test="status-mark"]').attributes()).toMatchObject({ 'aria-label': 'running', class: expect.stringContaining('text-success') });
    wrapper.unmount();
    current = status;
  });

  it('names the target group Exclude offers for an AWS workload, as before', async () => {
    current = { ...status, source: 'manager', targetGroupArn: 'arn:aws:elasticloadbalancing:eu-west-3:111122223333:targetgroup/shop/0123456789abcdef' };
    document.querySelectorAll('[data-test="action"]').forEach((item) => item.closest('.v-overlay')?.remove());
    const wrapper = await mountView('operator');
    await wrapper.find('[data-test="actions"]').trigger('click');
    await flushPromises();
    [...document.querySelectorAll<HTMLElement>('[data-test="action"]')].find((i) => i.textContent?.trim() === 'Exclude')!.click();
    await flushPromises();
    expect(document.querySelector('.v-dialog')!.textContent).toContain('Target group shop (this workload)');
    wrapper.unmount();
    current = status;
  });

  it('groups its actions in one menu on the right of its header: wake, nap, pause, rename, exclude, offboard (user request)', async () => {
    current = { ...status, source: 'manager', targetGroupArn: 'arn:aws:elasticloadbalancing:eu-west-3:111122223333:targetgroup/shop/0123456789abcdef' };
    const wrapper = await mountView('operator');
    const header = wrapper.find('[data-test="header"]');
    expect(header.findAll('button').map((b) => b.text()).filter((t) => ACTIONS.includes(t))).toEqual([]);
    expect(header.find('button[aria-label="Rename"]').exists()).toBe(false);
    await header.find('[data-test="actions"]').trigger('click');
    await flushPromises();
    const items = [...document.querySelectorAll<HTMLElement>('[data-test="action"]')];
    expect(items.map((i) => [i.textContent?.trim(), i.classList.contains('v-list-item--disabled')])).toEqual([
      ['Wake', true], ['Nap', false], ['Pause', false], ['Rename', false], ['Exclude', false], ['Offboard', false],
    ]);
    items[1]!.click();
    await flushPromises();
    expect(document.body.textContent).toContain('Nap ligoj-ui-prod?');
    wrapper.unmount();
    current = status;
  });

  it('offers no action to viewers, and only what a workload written in Terraform allows', async () => {
    const viewer = await mountView();
    expect(viewer.find('[data-test="actions"]').exists()).toBe(false);
    viewer.unmount();
    current = { ...status, state: 'ASLEEP', source: 'terraform' };
    const operator = await mountView('operator');
    await operator.find('[data-test="actions"]').trigger('click');
    await flushPromises();
    expect([...document.querySelectorAll('[data-test="action"]')].map((i) => i.textContent?.trim())).toEqual(['Wake', 'Nap', 'Pause']);
    operator.unmount();
    current = status;
  });

  it('shows in its header its time in each state over 7 days, the bar of its Workloads row (user request)', async () => {
    const states7d = { from: '2026-10-02T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', totals: { ASLEEP: 500_000, AWAKE: 104_800 } };
    current = { ...status, states7d, idleHours7d: 150, requests7d: 12 };
    const wrapper = await mountView();
    const bar = wrapper.find('[data-test="header"]').findComponent(StateBar);
    expect(bar.props()).toMatchObject({ states: states7d, idleHours7d: 150, requests7d: 12 });
    wrapper.unmount();
    current = status;
  });

  it('shows its Idle window card after its history (R10)', async () => {
    const wrapper = await mountView();
    const card = wrapper.findComponent(IdleWindowCard);
    expect(card.exists()).toBe(true);
    // A Terraform workload (the fixture's router names no source: an older one) is not applied from here.
    expect(card.props()).toEqual({ router: 'dmtr-dev', id: '5cdfbf844b925bf8', source: undefined, canApply: false, levels: false });
    wrapper.unmount();
  });

  it('says why the last wake failed, how many times in a row, and when a request retries it (R7b)', async () => {
    current = {
      ...status, state: 'FAILED', failedAt: minutesAgo(2), consecutiveFailures: 3, nextAttemptAt: new Date(Date.now() + 4 * 60_000).toISOString(), fallbacks: [],
      failure: { kind: 'capacity', step: 'wake', backend: 'rds-instance:shop-db', message: 'no capacity for db.t4g.micro in eu-west-3a', at: minutesAgo(2) },
    };
    const wrapper = await mountView();
    const alert = wrapper.find('[data-test="failure"]');
    expect(alert.text()).toContain('Last wake failed: no capacity');
    expect(alert.text()).toContain('no capacity for db.t4g.micro in eu-west-3a');
    expect(alert.text()).toContain('shop-db');
    expect(alert.text()).toContain('3 failures in a row');
    expect(alert.text()).toContain('next attempt in 4 min');
    wrapper.unmount();
    current = status;
  });

  it('says which instances run on a fallback instance type, until the next nap (R7b)', async () => {
    current = { ...status, fallbacks: [{ instance: 'i-0123456789abcdef0', from: 't3.medium', to: 't3a.medium' }] };
    const wrapper = await mountView();
    expect(wrapper.find('[data-test="failure"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="fallbacks"]').text()).toMatch(/i-0123456789abcdef0 on t3a\.medium instead of t3\.medium.*next nap/);
    wrapper.unmount();
    current = status;
  });


  it('says in its costs area the energy its naps did not use and its carbon, as the API estimates it with Cloud Carbon Footprint\'s coefficients', async () => {
    // The API's estimate with the workload's figures (energy.ts there): the view computes nothing.
    current = {
      ...status, account: '111122223333', region: 'eu-west-3',
      backends: [{ kind: 'rds-instance', id: 'shop-db', status: 'stopped', companion: true }],
      costs: {
        baseline: { kind: 'always' }, from: '2026-09-09T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', napAt: '2026-10-09T04:51:00.000Z', savedShare: 0.9,
        items: [{ item: { kind: 'rds', class: 'db.t4g.micro', engine: 'postgres', multiAz: false }, hourly: 0.017 }], saved: { usd: 3.2, hours: 600, unpricedHours: 0 },
      },
      energy: { kwh: 4.14, co2Kg: 0.211, estimated: 1 },
    };
    const wrapper = await mountView();
    const energy = wrapper.find('[data-test="energy"]');
    expect(energy.text()).toContain('Energy not used (estimate)');
    expect(energy.text()).toMatch(/4\.1\s*kWh/);
    expect(energy.text()).toMatch(/0\.21\s*kg CO₂e/);
    expect(energy.text()).toContain('Cloud Carbon Footprint\'s coefficients for AWS; not a measure');
    // Its figures' labels in a few plain words, as the Workloads strip's (the user, 2026-11-03).
    expect(wrapper.findAll('.dm-costs .dm-figure__label').map((l) => l.text())).toEqual(['saved by its naps', 'a month', 'base cost an hour']);
    wrapper.unmount();
    // Without an estimate (no priced nap yet, or nothing of a known size stopped), no energy is said.
    for (const without of [status, { ...current, energy: { kwh: 0, co2Kg: 0, estimated: 0 } }]) {
      current = without;
      const plain = await mountView();
      expect(plain.find('[data-test="energy"]').exists()).toBe(false);
      plain.unmount();
    }
    current = status;
  });

  it('dates the state from when it began, not from the last write of the workload', async () => {
    setActivePinia(createPinia());
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads/:router/:id', component: WorkloadView }] });
    await router.push('/workloads/dmtr-dev/5cdfbf844b925bf8');
    const wrapper = mount(WorkloadView, { props: { router: 'dmtr-dev', id: '5cdfbf844b925bf8' }, global: { plugins: [createVuetify({ components, directives }), router] } });
    await flushPromises();
    const rows = Object.fromEntries(wrapper.findAll('tr').map((tr) => [tr.find('th').text(), tr.find('td').text()]));
    expect(rows['Awake since']).toBe('35 min ago');
    expect(rows['Last state change']).toBeUndefined();
    // The header: the state's icon, then since when, its word only in the icon's name (tables design §3).
    expect(wrapper.find('.dm-hero__since').text()).toBe('since 35 min ago');
    wrapper.unmount();
  });

  // R11: tags, and the actions the caller's grants allow.
  const openActions = async (wrapper: Awaited<ReturnType<typeof mountView>>) => {
    await wrapper.find('[data-test="actions"]').trigger('click');
    await flushPromises();
    return [...document.querySelectorAll('[data-test="action"]')].map((i) => i.textContent?.trim());
  };

  it('offers a member only what `can` allows: a wake grant gives Wake, no Nap, Pause or Resume (R11)', async () => {
    current = { ...status, state: 'ASLEEP', tags: { team: 'payments' }, can: { wake: true, nap: false } };
    const member = await mountView('member');
    expect(await openActions(member)).toEqual(['Wake']);
    member.unmount();
    current = { ...status, tags: { team: 'payments' }, can: { wake: false, nap: true } };
    const napper = await mountView('member');
    expect(await openActions(napper)).toEqual(['Nap', 'Pause']);
    napper.unmount();
    current = { ...status, tags: { team: 'payments' }, can: { wake: false, nap: false } };
    const reader = await mountView('member');
    expect(reader.find('[data-test="actions"]').exists()).toBe(false);
    reader.unmount();
    current = status;
  });

  it('hides Wake from an operator whose payload says they cannot, and keeps the built-in menu without `can` (older API)', async () => {
    current = { ...status, state: 'ASLEEP', source: 'terraform', can: { wake: false, nap: true } };
    const wrapper = await mountView('operator');
    expect(await openActions(wrapper)).toEqual(['Nap', 'Pause']);
    wrapper.unmount();
    current = status;
  });

  it('pauses without waking where the caller cannot wake: "leave it asleep" is forced', async () => {
    current = { ...status, tags: {}, can: { wake: false, nap: true } };
    const wrapper = await mountView('member');
    await openActions(wrapper);
    ([...document.querySelectorAll('[data-test="action"]')].find((i) => i.textContent?.trim() === 'Pause') as HTMLElement).click();
    await flushPromises();
    const box = document.querySelector<HTMLInputElement>('.v-dialog input[type="checkbox"]')!;
    expect([box.checked, box.disabled]).toEqual([true, true]);
    expect(document.body.textContent).toContain('needs the wake permission');
    wrapper.unmount();
    current = status;
  });

  it('shows its tags as chips', async () => {
    current = { ...status, source: 'manager', tags: { team: 'payments', env: 'staging' } };
    const wrapper = await mountView('viewer');
    expect(wrapper.findAll('[data-test="tag"]').map((t) => t.text())).toEqual(['env=staging', 'team=payments']);
    expect(wrapper.find('[data-test="edit-tags"]').exists()).toBe(false);
    wrapper.unmount();
    current = status;
  });

  it('shows its Schedule card after its history, with the schedule and next events from the API (R12)', async () => {
    current = { ...status, can: { wake: true, nap: true }, schedule: { timeZone: 'Europe/Paris', windows: [{ kind: 'awake', days: ['mon', 'tue'], start: '08:00', end: '19:00' }] }, next: [{ at: '2026-10-20T06:00:00.000Z', kind: 'awake-start', window: 0 }], maintenanceDue: null };
    const wrapper = await mountView('operator');
    expect(wrapper.find('[data-test="schedule-card"]').text()).toContain('Mon, Tue');
    expect(wrapper.find('[data-test="edit-schedule"]').exists()).toBe(true);
    wrapper.unmount();
    current = { ...status, can: { wake: true, nap: false }, schedule: null, next: [], maintenanceDue: null };
    const member = await mountView('member');
    expect(member.find('[data-test="edit-schedule"]').exists()).toBe(false);
    member.unmount();
    current = status;
  });

  it('gives its schedule dialog the kinds of its backends, its companion databases last', async () => {
    current = { ...status, can: { wake: true, nap: true }, schedule: null, next: [], maintenanceDue: null,
      backends: [{ kind: 'rds-instance', id: 'shop-db', status: 'running', companion: true }, { kind: 'ecs', id: 'arn:aws:ecs:eu-west-3:111122223333:service/main/shop', status: 'running' }] };
    const wrapper = await mountView('operator');
    expect(wrapper.findComponent(ScheduleDialog).props('kinds')).toEqual(['ecs', 'rds-instance']);
    wrapper.unmount();
    current = status;
  });

  it('puts the schedule, keeps the dialog open with the 400 text, then closes on success (R12)', async () => {
    current = { ...status, can: { wake: true, nap: true }, schedule: null, next: [], maintenanceDue: null };
    const calls: [string, RequestInit | undefined][] = [];
    let fail = true;
    vi.mocked(api).mockImplementation((async (path: string, init?: RequestInit) => {
      calls.push([path, init]);
      if (init?.method === 'PUT') {
        if (fail) throw new Error('windows[0].end: overlaps windows[1]');
        return { schedule: {}, next: [], maintenanceDue: null };
      }
      return structuredClone(current);
    }) as never);
    const wrapper = await mountView('operator');
    await wrapper.find('[data-test="edit-schedule"]').trigger('click');
    await flushPromises();
    const dialog = () => document.querySelector('.v-dialog')!;
    const click = (label: string) => ([...dialog().querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLElement).click();
    (dialog().querySelector('[data-test="add-awake"]') as HTMLElement).click();
    await flushPromises();
    click('Save');
    await flushPromises();
    const put = calls.find(([, init]) => init?.method === 'PUT')!;
    expect(put[0]).toBe('/workloads/dmtr-dev/5cdfbf844b925bf8/schedule');
    expect(JSON.parse(put[1]!.body as string).windows).toEqual([{ kind: 'awake', days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '08:00', end: '19:00' }]);
    expect(dialog().textContent).toContain('windows[0].end: overlaps windows[1]');
    fail = false;
    click('Save');
    await flushPromises();
    expect(document.body.textContent).toMatch(/Schedule of .+ saved/);
    wrapper.unmount();
    current = status;
  });

  it('clears the schedule after the confirmation: DELETE, then a refresh (R12)', async () => {
    current = { ...status, can: { wake: true, nap: true }, schedule: { timeZone: 'Europe/Paris', windows: [{ kind: 'awake', days: ['mon'], start: '08:00', end: '19:00' }] }, next: [], maintenanceDue: null };
    const calls: [string, RequestInit | undefined][] = [];
    vi.mocked(api).mockImplementation((async (path: string, init?: RequestInit) => { calls.push([path, init]); return init?.method === 'DELETE' ? { cleared: true } : structuredClone(current); }) as never);
    const wrapper = await mountView('operator');
    await wrapper.find('[data-test="clear-schedule"]').trigger('click');
    await flushPromises();
    const before = calls.length;
    ([...document.querySelectorAll('.v-dialog button')].find((b) => b.textContent?.trim() === 'Clear') as HTMLElement).click();
    await flushPromises();
    const del = calls.find(([, init]) => init?.method === 'DELETE')!;
    expect(del[0]).toBe('/workloads/dmtr-dev/5cdfbf844b925bf8/schedule');
    expect(calls.slice(before).some(([p, init]) => p === '/workloads/dmtr-dev/5cdfbf844b925bf8' && !init?.method)).toBe(true);
    expect(document.body.textContent).toMatch(/Schedule of .+ cleared/);
    wrapper.unmount();
    current = status;
  });

  it('clears the schedule from its dialog: DELETE, the dialog closes, a refresh; a refusal stays in the dialog (R12)', async () => {
    current = { ...status, can: { wake: true, nap: true }, schedule: { timeZone: 'Europe/Paris', windows: [{ kind: 'awake', days: ['mon'], start: '08:00', end: '19:00' }] }, next: [], maintenanceDue: null };
    const calls: [string, RequestInit | undefined][] = [];
    let fail = true;
    vi.mocked(api).mockImplementation((async (path: string, init?: RequestInit) => {
      calls.push([path, init]);
      if (init?.method === 'DELETE') { if (fail) throw new Error('the router is busy'); return { cleared: true }; }
      return structuredClone(current);
    }) as never);
    const wrapper = await mountView('operator');
    await wrapper.find('[data-test="edit-schedule"]').trigger('click');
    await flushPromises();
    const click = (label: string) => ([...document.querySelectorAll('.v-dialog button')].find((b) => b.textContent?.trim() === label) as HTMLElement).click();
    click('Clear schedule');
    await flushPromises();
    click('Clear');
    await flushPromises();
    expect(document.querySelector('.v-dialog')!.textContent).toContain('the router is busy');
    fail = false;
    const before = calls.length;
    click('Clear');
    await flushPromises();
    expect(calls.filter(([, init]) => init?.method === 'DELETE').map(([p]) => p)).toEqual(['/workloads/dmtr-dev/5cdfbf844b925bf8/schedule', '/workloads/dmtr-dev/5cdfbf844b925bf8/schedule']);
    expect(calls.slice(before).some(([p, init]) => p === '/workloads/dmtr-dev/5cdfbf844b925bf8' && !init?.method)).toBe(true);
    expect(document.body.textContent).toMatch(/Schedule of .+ cleared/);
    wrapper.unmount();
    current = status;
  });

  it('shows a 409 (a router before 0.31.0) in the dialog (R12)', async () => {
    current = { ...status, can: { wake: true, nap: true }, schedule: null, next: [], maintenanceDue: null };
    vi.mocked(api).mockImplementation((async (_path: string, init?: RequestInit) => {
      if (init?.method === 'PUT') throw new Error('upgrade the router to 0.31.0 or later');
      return structuredClone(current);
    }) as never);
    const wrapper = await mountView('operator');
    await wrapper.find('[data-test="edit-schedule"]').trigger('click');
    await flushPromises();
    const dialog = () => document.querySelector('.v-dialog')!;
    const click = (label: string) => ([...dialog().querySelectorAll('button')].find((b) => b.textContent?.trim() === label) as HTMLElement).click();
    (dialog().querySelector('[data-test="add-awake"]') as HTMLElement).click();
    await flushPromises();
    click('Save');
    await flushPromises();
    expect(dialog().textContent).toContain('upgrade the router to 0.31.0 or later');
    wrapper.unmount();
    current = status;
  });

  it('lets an administrator edit the tags of a manager workload, sending the rows as an object', async () => {
    current = { ...status, source: 'manager', tags: { team: 'payments' } };
    const calls: [string, RequestInit | undefined][] = [];
    vi.mocked(api).mockImplementation((async (path: string, init?: RequestInit) => { calls.push([path, init]); return structuredClone(current); }) as never);
    const wrapper = await mountView('admin');
    await wrapper.find('[data-test="edit-tags"]').trigger('click');
    await flushPromises();
    const dialog = () => document.querySelector('.v-dialog')!;
    expect([...dialog().querySelectorAll<HTMLInputElement>('input')].map((i) => i.value)).toEqual(['team', 'payments']);
    (dialog().querySelector('[data-test="add-tag"]') as HTMLElement).click();
    await flushPromises();
    const inputs = [...dialog().querySelectorAll<HTMLInputElement>('input')];
    inputs[2]!.value = 'env';
    inputs[2]!.dispatchEvent(new Event('input'));
    await flushPromises();
    inputs[3]!.value = 'staging';
    inputs[3]!.dispatchEvent(new Event('input'));
    await flushPromises();
    ([...dialog().querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Save') as HTMLElement).click();
    await flushPromises();
    const put = calls.find(([, init]) => init?.method === 'PUT')!;
    expect(put[0]).toBe('/workloads/dmtr-dev/5cdfbf844b925bf8/tags');
    expect(JSON.parse(put[1]!.body as string)).toEqual({ tags: { team: 'payments', env: 'staging' } });
    wrapper.unmount();
    current = status;
  });

  it('refuses tags the rules refuse before sending them, with the router\'s words', async () => {
    current = { ...status, source: 'manager', tags: { team: 'payments' } };
    const wrapper = await mountView('admin');
    await wrapper.find('[data-test="edit-tags"]').trigger('click');
    await flushPromises();
    const key = document.querySelector<HTMLInputElement>('.v-dialog input')!;
    key.value = 'Dormeto:x';
    key.dispatchEvent(new Event('input'));
    await flushPromises();
    expect(document.querySelector('.v-dialog')!.textContent).toContain('the dormeto: prefix is reserved');
    expect(([...document.querySelectorAll('.v-dialog button')].find((b) => b.textContent?.trim() === 'Save') as HTMLButtonElement).disabled).toBe(true);
    wrapper.unmount();
    current = status;
  });

  it('says the tags are unknown, with no edit button, when the router reports none (before 0.30.0), even for an administrator', async () => {
    current = { ...status, source: 'manager' };
    const wrapper = await mountView('admin');
    expect(wrapper.find('[data-test="tags"]').text()).toContain('Tags unknown (router before 0.30.0)');
    expect(wrapper.find('[data-test="edit-tags"]').exists()).toBe(false);
    wrapper.unmount();
    current = status;
  });

  it('offers Edit tags to an administrator on a manager workload only, not on one that is neither manager nor Terraform', async () => {
    current = { ...status, tags: { team: 'payments' } };
    const wrapper = await mountView('admin');
    expect(wrapper.find('[data-test="edit-tags"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="tags-terraform"]').exists()).toBe(false);
    wrapper.unmount();
    current = { ...status, source: 'manager', tags: { team: 'payments' } };
    const manager = await mountView('admin');
    expect(manager.find('[data-test="edit-tags"]').exists()).toBe(true);
    manager.unmount();
    current = status;
  });

  it('shows a member the router and the pause links as plain text, an administrator as links', async () => {
    current = { ...status, tags: { team: 'payments' }, can: { wake: false, nap: false }, pauses: [{ scope: 'router', by: 'ops', at: minutesAgo(5), reason: 'maintenance' }, { scope: 'workload', exclusionId: 'ex-1', by: 'ops', at: minutesAgo(5), reason: 'excluded: shared' }] };
    const member = await mountView('member');
    expect(member.find('.dm-hero__router').element.tagName).toBe('SPAN');
    expect(member.find('.dm-hero__router').text()).toBe('dmtr-dev');
    expect(member.text()).not.toContain('Resume the router');
    expect(member.text()).not.toContain('Lift the exclusion in Discovery');
    member.unmount();
    const admin = await mountView('admin');
    expect(admin.find('a.dm-hero__router').attributes('href')).toBe('/routers/dmtr-dev');
    expect(admin.text()).toContain('Resume the router');
    expect(admin.text()).toContain('Lift the exclusion in Discovery');
    admin.unmount();
    current = status;
  });

  it('says a Terraform workload\'s tags are set in Terraform, with no edit button, even for an administrator', async () => {
    current = { ...status, source: 'terraform', tags: { team: 'payments' } };
    const wrapper = await mountView('admin');
    expect(wrapper.find('[data-test="edit-tags"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="tags-terraform"]').text()).toContain('set in Terraform');
    wrapper.unmount();
    current = status;
  });

  describe('the Hibernate row (EC2 hibernation)', () => {
    const hibernation = (over: Record<string, unknown> = {}) => ({
      hibernate: true, from: 'router', workload: null, router: true, manager: { hibernate: true, readAt: minutesAgo(2), error: null },
      instances: [{ id: 'i-0abc', configured: false, hibernated: false }, { id: 'i-0b', configured: true, hibernated: false }, { id: 'i-0c', configured: true, hibernated: false }],
      freshBoot: false, ...over,
    });
    const row = (wrapper: Awaited<ReturnType<typeof mountView>>) => wrapper.find('[data-test="hibernate"]');
    const dialogButton = (text: string) => [...document.querySelectorAll('.v-dialog button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
    const puts = () => vi.mocked(api).mock.calls.filter(([, init]) => init?.method === 'PUT');
    // Its EC2 instances outside an Auto Scaling group: the only backends hibernation applies to.
    const ec2 = { backends: [{ kind: 'instance', id: 'i-0b', status: 'running' }] };

    it('shows the line and which instances can hibernate', async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation() };
      const wrapper = await mountView('operator');
      expect(row(wrapper).text()).toContain('On, from the router');
      expect(row(wrapper).text()).toContain('2 of 3 instances were launched with hibernation; i-0abc is stopped instead');
      wrapper.unmount();
      current = status;
    });

    it('leaves out the readiness line when the value is off', async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation({ hibernate: false, from: 'fallback-types' }) };
      const wrapper = await mountView('admin');
      expect(row(wrapper).text()).toContain('Off: the workload has fallback instance types');
      expect(row(wrapper).text()).not.toContain('launched with hibernation');
      wrapper.unmount();
      current = status;
    });

    it('shows nothing for a router before 0.32.0 (no hibernation in its answer)', async () => {
      current = { ...status, source: 'manager' };
      const wrapper = await mountView('admin');
      expect(row(wrapper).exists()).toBe(false);
      wrapper.unmount();
    });

    it("Inherit sends {hibernate: null}, Off sends false; the choice starts at the workload's own value", async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation({ hibernate: false, from: 'workload', workload: false }) };
      const wrapper = await mountView('operator');
      vi.mocked(api).mockClear();
      await row(wrapper).find('[data-test="edit-hibernate"]').trigger('click');
      await flushPromises();
      expect((document.querySelector('.v-dialog input[type="radio"][value="off"]') as HTMLInputElement).checked).toBe(true);
      (document.querySelector('.v-dialog input[type="radio"][value="inherit"]') as HTMLInputElement).click();
      await flushPromises();
      dialogButton('Save').click();
      await flushPromises();
      expect(puts()).toHaveLength(1);
      expect(puts()[0]![0]).toBe('/workloads/dmtr-dev/5cdfbf844b925bf8/settings');
      expect(JSON.parse(String(puts()[0]![1]!.body))).toEqual({ hibernate: null });
      wrapper.unmount();
      current = status;
    });

    it('sends false for Off', async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation() };
      const wrapper = await mountView('admin');
      vi.mocked(api).mockClear();
      await row(wrapper).find('[data-test="edit-hibernate"]').trigger('click');
      await flushPromises();
      (document.querySelector('.v-dialog input[type="radio"][value="off"]') as HTMLInputElement).click();
      await flushPromises();
      dialogButton('Save').click();
      await flushPromises();
      expect(JSON.parse(String(puts()[0]![1]!.body))).toEqual({ hibernate: false });
      wrapper.unmount();
      current = status;
    });

    it('has no Edit for a Terraform workload, which says where to set it', async () => {
      current = { ...status, ...ec2, source: 'terraform', hibernation: hibernation() };
      const wrapper = await mountView('admin');
      expect(row(wrapper).find('[data-test="edit-hibernate"]').exists()).toBe(false);
      expect(row(wrapper).text()).toContain('set hibernate in its workload module');
      wrapper.unmount();
      current = status;
    });

    it('has no Edit for a viewer', async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation() };
      const wrapper = await mountView('viewer');
      expect(row(wrapper).text()).toContain('On, from the router');
      expect(row(wrapper).find('[data-test="edit-hibernate"]').exists()).toBe(false);
      wrapper.unmount();
      current = status;
    });

    it('says it does not apply, with no Edit, to a workload without an EC2 instance outside an Auto Scaling group', async () => {
      // An Auto Scaling group, ECS, a database alone: the router still answers a resolution, with no instances or none listed.
      for (const backends of [[{ kind: 'asg', id: 'shop-asg', status: 'running' }], [{ kind: 'ecs', id: 'arn:aws:ecs:eu-west-3:1:service/main/shop', status: 'running' }], [{ kind: 'rds-instance', id: 'shop-db', status: 'running' }]]) {
        current = { ...status, backends, source: 'manager', hibernation: hibernation({ instances: backends[0]!.kind === 'asg' ? [] : null }) };
        const wrapper = await mountView('admin');
        expect(row(wrapper).text()).toContain('Hibernate: does not apply (EC2 instances outside an Auto Scaling group only)');
        expect(row(wrapper).text()).not.toContain('On, from the router');
        expect(row(wrapper).find('[data-test="edit-hibernate"]').exists()).toBe(false);
        wrapper.unmount();
      }
      current = status;
    });

    it("says Off for now while the router has not read the manager's settings", async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation({ hibernate: false, from: 'manager', router: null, unknown: true, manager: { hibernate: null, readAt: null, error: null } }) };
      const wrapper = await mountView('viewer');
      expect(row(wrapper).text()).toContain("Off for now: the router has not read the manager's settings yet (naps stop)");
      wrapper.unmount();
      current = status;
    });

    it('says the next nap stops the instances after 59 days hibernated', async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation({ freshBoot: true }) };
      const wrapper = await mountView('viewer');
      expect(row(wrapper).text()).toContain('The next nap stops the instances (a fresh boot after 59 days hibernated)');
      wrapper.unmount();
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation() };
      const plain = await mountView('viewer');
      expect(row(plain).text()).not.toContain('fresh boot');
      plain.unmount();
      current = status;
    });

    it('its dialog says which instances it concerns, and that hibernation is chosen at launch', async () => {
      current = { ...status, ...ec2, source: 'manager', hibernation: hibernation() };
      const wrapper = await mountView('operator');
      await row(wrapper).find('[data-test="edit-hibernate"]').trigger('click');
      await flushPromises();
      const text = document.querySelector('.v-overlay--active.v-dialog')!.textContent;
      expect(text).toContain('EC2 instances outside an Auto Scaling group (not ECS)');
      expect(text).toContain('Dormeto does not enable hibernation on an instance: it is chosen when the instance is launched.');
      expect(text).not.toContain('never launches');
      wrapper.unmount();
      document.body.innerHTML = '';
      current = status;
    });

    it('says hibernated beside the state while asleep with a hibernated instance', async () => {
      current = { ...status, ...ec2, state: 'ASLEEP', source: 'manager', hibernation: hibernation({ instances: [{ id: 'i-0b', configured: true, hibernated: true }] }) };
      const wrapper = await mountView('viewer');
      expect(wrapper.find('[data-test="hibernated"]').text()).toBe('hibernated');
      wrapper.unmount();
      current = { ...status, state: 'AWAKE', hibernation: hibernation() };
      const awake = await mountView('viewer');
      expect(awake.find('[data-test="hibernated"]').exists()).toBe(false);
      awake.unmount();
      current = status;
    });
  });

  describe('the Description card', () => {
    const DESCRIPTION = { text: '# Shop\n\nfront\nback\n\n1. one\n2. [wiki](https://wiki.example.com)', by: 'fab@example.com', at: minutesAgo(120) };
    const card = (w: Awaited<ReturnType<typeof mountView>>) => w.find('[data-test="description-card"]');
    const dialogButton = (text: string) => [...document.querySelectorAll('.v-dialog button')].find((b) => b.textContent?.trim() === text) as HTMLButtonElement;
    const isOpen = (w: Awaited<ReturnType<typeof mountView>>) => w.findComponent(DescriptionCard).findComponent({ name: 'VDialog' }).props('modelValue');
    const writes = () => vi.mocked(api).mock.calls.filter(([path]) => path.endsWith('/description'));
    // Earlier tests leave their dialogs in the document: start from an empty one.
    // (and an api that answers `current`: earlier tests replaced the mock's implementation).
    beforeEach(() => {
      document.body.innerHTML = '';
      vi.mocked(api).mockImplementation((async (path: string) => {
        if (path.endsWith('/description') && descriptionRefusal) throw new Error(descriptionRefusal);
        return structuredClone(current);
      }) as never);
    });
    const done = () => { current = status; descriptionRefusal = ''; document.body.innerHTML = ''; };

    it('draws the text with who wrote it and when; a viewer has no Edit', async () => {
      current = { ...status, description: DESCRIPTION };
      const w = await mountView('viewer');
      expect(card(w).find('h4').text()).toBe('Shop');
      expect(card(w).findAll('ol li').map((l) => l.text())).toEqual(['one', 'wiki']);
      expect(card(w).find('[data-test="description-by"]').text()).toBe('— fab@example.com, 2 h ago');
      expect(card(w).find('[data-test="edit-description"]').exists()).toBe(false);
      w.unmount();
      done();
    });

    it('says "No description"; operators and administrators may add one, viewers and members may not', async () => {
      current = { ...status, description: null };
      for (const role of ['operator', 'admin'] as const) {
        const w = await mountView(role);
        expect(card(w).text()).toContain('No description');
        expect(card(w).get('[data-test="edit-description"]').text()).toBe('Add a description');
        w.unmount();
      }
      for (const role of ['viewer', 'member'] as const) {
        const w = await mountView(role);
        expect(card(w).text()).toContain('No description');
        expect(card(w).find('[data-test="edit-description"]').exists()).toBe(false);
        w.unmount();
      }
      done();
    });

    it('shows nothing when the answer has no description key (a store error, or before 0.19.0)', async () => {
      current = status;
      const w = await mountView('operator');
      expect(card(w).exists()).toBe(false);
      expect(w.text()).not.toContain('Add a description');
      w.unmount();
      done();
    });

    it('PUTs the text; a 400 stays in the dialog, which stays open', async () => {
      current = { ...status, description: DESCRIPTION };
      const w = await mountView('operator');
      await card(w).get('[data-test="edit-description"]').trigger('click');
      await flushPromises();
      const area = document.querySelector('[data-test="description-text"] textarea') as HTMLTextAreaElement;
      area.value = 'The shop';
      area.dispatchEvent(new Event('input'));
      await nextTick();
      vi.mocked(api).mockClear();
      descriptionRefusal = 'text must be at most 4000 characters';
      dialogButton('Save').click();
      await flushPromises();
      expect(writes()).toHaveLength(1);
      expect(writes()[0]![0]).toBe('/workloads/dmtr-dev/5cdfbf844b925bf8/description');
      expect(writes()[0]![1]).toMatchObject({ method: 'PUT' });
      expect(JSON.parse(String(writes()[0]![1]!.body))).toEqual({ text: 'The shop' });
      await vi.waitFor(() => expect(document.querySelector('[data-test="description-error"]')?.textContent).toContain('at most 4000 characters'));
      expect(isOpen(w)).toBe(true);
      w.unmount();
      done();
    });

    it('Clear sends DELETE and closes the dialog', async () => {
      current = { ...status, description: DESCRIPTION };
      const w = await mountView('admin');
      await card(w).get('[data-test="edit-description"]').trigger('click');
      await flushPromises();
      vi.mocked(api).mockClear();
      current = { ...status, description: null };
      dialogButton('Clear').click();
      await flushPromises();
      expect(writes()).toHaveLength(0);
      (document.querySelector('[data-test="confirm-clear"]') as HTMLButtonElement).click();
      await flushPromises();
      expect(writes()).toHaveLength(1);
      expect(writes()[0]![1]).toMatchObject({ method: 'DELETE' });
      expect(isOpen(w)).toBe(false);
      expect(card(w).text()).toContain('No description');
      w.unmount();
      done();
    });

    it('reads it from GET …/description: shown while the router cannot be reached', async () => {
      vi.mocked(api).mockImplementation((async (path: string) => {
        if (path.endsWith('/description')) return { description: DESCRIPTION };
        throw new Error('router dmtr-dev: Task timed out after 30.00 seconds');
      }) as never);
      const w = await mountView('operator');
      expect(w.text()).toContain('Task timed out');
      expect(card(w).find('h4').text()).toBe('Shop');
      expect(vi.mocked(api).mock.calls.some(([path, init]) => path === '/workloads/dmtr-dev/5cdfbf844b925bf8/description' && !init)).toBe(true);
      w.unmount();
      done();
    });

    it('shows nothing when that read fails, never "Add a description" over a text it could not read', async () => {
      current = { ...status, description: null };
      vi.mocked(api).mockImplementation((async (path: string) => {
        if (path.endsWith('/description')) throw new Error('internal error');
        return structuredClone(current);
      }) as never);
      const w = await mountView('operator');
      expect(card(w).exists()).toBe(false);
      expect(w.text()).not.toContain('Add a description');
      w.unmount();
      done();
    });

    it('shows what the PUT answered at once, without reading the workload again', async () => {
      const SAVED = { text: 'The shop', by: 'ops@example.com', at: minutesAgo(0) };
      current = { ...status, description: DESCRIPTION };
      const w = await mountView('operator');
      await card(w).get('[data-test="edit-description"]').trigger('click');
      await flushPromises();
      vi.mocked(api).mockImplementation((async (path: string, init?: RequestInit) => (init?.method === 'PUT' ? { description: SAVED } : structuredClone(current))) as never);
      vi.mocked(api).mockClear();
      const area = document.querySelector('[data-test="description-text"] textarea') as HTMLTextAreaElement;
      area.value = 'The shop';
      area.dispatchEvent(new Event('input'));
      await nextTick();
      dialogButton('Save').click();
      await flushPromises();
      expect(card(w).find('[data-test="description-text-drawn"]').text()).toBe('The shop');
      expect(vi.mocked(api).mock.calls.map(([path]) => path)).toEqual(['/workloads/dmtr-dev/5cdfbf844b925bf8/description']);
      w.unmount();
      done();
    });
  });

  describe('the Waiting page card', () => {
    it('is on the workload\'s page, reading its own route', async () => {
      const w = await mountView('admin');
      expect(w.find('[data-test="waiting-page-card"]').exists()).toBe(true);
      expect(vi.mocked(api).mock.calls.some(([path]) => path === '/workloads/dmtr-dev/5cdfbf844b925bf8/waiting-page')).toBe(true);
      w.unmount();
    });
  });
});


// Settings at scale (vision design §9): each setting with its source, edited per field, the advisor's window in one click.
describe('a workload\'s settings at scale (routers 0.37.0)', () => {
  const scaled = {
    ...status, source: 'manager', router: { version: '0.37.0', build: 'b' },
    settings: { ...status.settings, failedRetrySeconds: 60 },
    settingsFrom: { idleMinutes: 'workload', waitSeconds: 'type', drainSeconds: 'router', wakeTimeoutSeconds: 'default', maxHolders: 'organization', failedRetrySeconds: 'default', wakeMode: 'default' },
    type: { name: 'api', from: 'tags' },
    noWakeRules: [
      { name: 'health', level: 'organization', conditions: { pathPrefixes: ['/health'] } }, { name: 'health', level: 'router', terraform: true, conditions: { pathPrefixes: ['/health'] } },
      { name: 'own', level: 'workload', conditions: { pathPrefixes: ['/x'] } },
    ],
    wakeRules: [{ name: 'key', level: 'wake', from: 'type', conditions: { headers: [{ name: 'x-api-key', pattern: '.+' }] } }],
  };

  it('shows each setting with where it comes from, the type, and each rule\'s level', async () => {
    current = scaled;
    const wrapper = await mountView('operator');
    expect(wrapper.findAll('[data-test="setting-source"]').map((c) => c.text())).toEqual(['set on this workload', 'type api', 'router', 'built-in', 'organization', 'built-in']);
    expect(wrapper.find('[data-test="workload-type"]').text()).toBe('Type api, from its tags');
    expect(wrapper.findAll('[data-test="rule-level"]').map((c) => c.text())).toEqual(['no-wake · organization', 'no-wake · router (Terraform)', 'no-wake · workload', 'wake · type']);
    expect(wrapper.find('[data-test="edit-settings"]').exists()).toBe(true);
    wrapper.unmount();
    current = status;
  });

  it('shows an older router\'s values without sources, and offers no edit', async () => {
    current = { ...status, source: 'manager' };
    const wrapper = await mountView('operator');
    expect(wrapper.findAll('[data-test="setting-source"]')).toHaveLength(0);
    expect(wrapper.find('[data-test="workload-type"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="edit-settings"]').exists()).toBe(false);
    expect(wrapper.text()).toContain('Idle window 30 min');
    wrapper.unmount();
    current = status;
  });

  it('saves the keys the dialog changed, then reads the workload again', async () => {
    current = scaled;
    const wrapper = await mountView('operator');
    vi.mocked(api).mockClear();
    await wrapper.find('[data-test="edit-settings"]').trigger('click');
    await flushPromises();
    // Opening it reads the organization's types for its Type field.
    expect(vi.mocked(api).mock.calls[0]![0]).toBe('/settings/types');
    vi.mocked(api).mockClear();
    wrapper.findComponent(WorkloadSettingsDialog).vm.$emit('submit', { waitSeconds: 20, idleMinutes: null });
    await flushPromises();
    expect(vi.mocked(api).mock.calls[0]).toEqual(['/workloads/dmtr-dev/5cdfbf844b925bf8/settings', { method: 'PUT', body: JSON.stringify({ waitSeconds: 20, idleMinutes: null }) }]);
    expect(vi.mocked(api).mock.calls.length).toBeGreaterThan(1);
    expect(wrapper.text()).toContain('Settings saved');
    wrapper.unmount();
    current = status;
  });

  it('a Terraform workload has no edit: its module sets them; a viewer has none either', async () => {
    current = { ...scaled, source: 'terraform' };
    const terraform = await mountView('admin');
    expect(terraform.find('[data-test="edit-settings"]').exists()).toBe(false);
    expect(terraform.text()).toContain('set them in its workload module');
    terraform.unmount();
    current = scaled;
    const viewer = await mountView('viewer');
    expect(viewer.find('[data-test="edit-settings"]').exists()).toBe(false);
    viewer.unmount();
    current = status;
  });

  it('applies the advisor\'s recommended window for an operator on a manager workload', async () => {
    current = scaled;
    const wrapper = await mountView('operator');
    const card = wrapper.findComponent(IdleWindowCard);
    expect(card.props()).toMatchObject({ source: 'manager', canApply: true });
    vi.mocked(api).mockClear();
    card.vm.$emit('apply', 10);
    await flushPromises();
    expect(vi.mocked(api).mock.calls[0]).toEqual(['/workloads/dmtr-dev/5cdfbf844b925bf8/settings', { method: 'PUT', body: JSON.stringify({ idleMinutes: 10 }) }]);
    wrapper.unmount();
    current = status;
  });
});

describe('a Google Cloud workload', () => {
  const openActions = async (wrapper: Awaited<ReturnType<typeof mountView>>) => {
    await wrapper.find('[data-test="actions"]').trigger('click');
    await flushPromises();
    return [...document.querySelectorAll('[data-test="action"]')].map((i) => i.textContent?.trim());
  };
  const PROJECT = 'projects/dormeto-dev';
  const google = {
    ...status, name: 'Demo VM', source: 'cli', cloud: 'gcp', account: 'dormeto-dev', region: 'europe-west2', state: 'ASLEEP', hibernated: true, tags: { team: 'payments' },
    backendService: `${PROJECT}/global/backendServices/vm-demo`, wakerBackendService: `${PROJECT}/global/backendServices/vm-demo-waker`,
    urlMap: `${PROJECT}/global/urlMaps/dormeto-lb`, lb: { kind: 'global' },
    backends: [{ kind: 'instance', id: `${PROJECT}/zones/europe-west2-a/instances/vm-demo`, status: 'stopped' }, { kind: 'cloudsql-instance', id: `${PROJECT}/instances/db-demo`, status: 'stopped', companion: true }],
    costs: { baseline: { kind: 'always' }, from: '2026-09-09T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', napAt: '2026-10-09T04:51:00.000Z', savedShare: 0.9, items: [], saved: { usd: 0, hours: 600, unpricedHours: 0 } },
  } as Record<string, unknown>;
  delete google.targetGroupArn;

  it('links its backend services through their URL map, and its backends, in the Google Cloud console with the project', async () => {
    current = google;
    const wrapper = await mountView('operator');
    const card = wrapper.find('[data-test="load-balancing"]');
    expect(card.text()).toContain('vm-demo');
    expect(card.text()).toContain('vm-demo-waker');
    const lb = 'https://console.cloud.google.com/net-services/loadbalancing/details/http/dormeto-lb?project=dormeto-dev';
    expect(card.findAll('a').map((a) => a.attributes('href'))).toEqual([lb, lb, lb]);
    const links = wrapper.findAll('[data-test="backend"] a').map((a) => a.attributes('href'));
    expect(links).toEqual([
      'https://console.cloud.google.com/compute/instancesDetail/zones/europe-west2-a/instances/vm-demo?project=dormeto-dev',
      'https://console.cloud.google.com/sql/instances/db-demo/overview?project=dormeto-dev',
    ]);
    wrapper.unmount();
  });

  it('shows its backends with Google Cloud\'s icons and names, never an EC2 icon or alt, and names each console link by its resource', async () => {
    current = google;
    const wrapper = await mountView('operator');
    const [vm, db] = wrapper.findAll('[data-test="backend"]');
    for (const b of [vm!, db!]) {
      expect(b.find('img').exists()).toBe(false);
      expect(b.html()).not.toMatch(/EC2|Auto Scaling|RDS|Aurora/);
    }
    expect(vm!.find('[aria-label="Compute Engine VM"]').exists()).toBe(true);
    expect(db!.find('[aria-label="Cloud SQL instance"]').exists()).toBe(true);
    expect([vm!, db!].map((b) => b.find('a').attributes('aria-label'))).toEqual(['Open vm-demo in the Google Cloud console', 'Open db-demo in the Google Cloud console']);
    wrapper.unmount();
  });

  it('shows no state chip beside a backend whose status the router answers as null', async () => {
    current = { ...google, backends: (google.backends as Record<string, unknown>[]).map((b) => ({ ...b, status: null })) };
    const wrapper = await mountView('operator');
    const [vm, db] = wrapper.findAll('[data-test="backend"]');
    expect([vm!, db!].map((b) => b.find('.v-chip').exists())).toEqual([false, false]);
    wrapper.unmount();
  });

  it('says machine types, not instance types, for its VMs on fallbacks and the suspension they turn off', async () => {
    current = {
      ...google, state: 'AWAKE', fallbacks: [{ instance: 'vm-demo', from: 'n2-standard-2', to: 'n2d-standard-2' }],
      hibernation: { hibernate: false, from: 'fallback-types', workload: null, router: null, manager: null, instances: null, freshBoot: false },
    };
    const wrapper = await mountView('operator');
    expect(wrapper.find('[data-test="fallbacks"]').text()).toContain('On fallback machine types');
    expect(wrapper.find('[data-test="hibernate"]').text()).toContain('Off: the workload has fallback machine types');
    expect(wrapper.text()).not.toMatch(/instance types/);
    wrapper.unmount();
  });

  // The sweep of AWS's words on a Google Cloud workload's page (the final review's).
  it('says its wake, its failure, its tags and its settings in Google Cloud\'s words: no target, AWS tag or Lambda', async () => {
    current = { ...google, failure: { kind: 'unhealthy', step: 'wake', message: 'no backend of vm-demo healthy when the wake timed out', at: minutesAgo(3) }, settingsFrom: { waitSeconds: 'fixed', idleMinutes: 'organization' } };
    const wrapper = await mountView('admin');
    expect(wrapper.find('[data-test="failure"]').text()).toContain('Last wake failed: no healthy backend');
    expect(wrapper.html()).not.toMatch(/Lambda|healthy target|a target/);
    expect(wrapper.findAll('[data-test="setting-source"]').map((c) => c.text())).toContain('fixed on Google Cloud');
    await openActions(wrapper);
    ([...document.querySelectorAll<HTMLElement>('.v-overlay--active [data-test="action"]')].find((i) => i.textContent?.trim() === 'Wake'))!.click();
    await flushPromises();
    const wake = [...document.querySelectorAll('.v-dialog')].at(-1)!.textContent!;
    expect(wake).toContain('once its backend service\'s health check passes');
    expect(wake).not.toContain('target');
    wrapper.unmount();
    const tagged = await mountView('admin');
    await tagged.find('[data-test="edit-tags"]').trigger('click');
    await flushPromises();
    const tags = [...document.querySelectorAll('.v-dialog')].at(-1)!.textContent!;
    expect(tags).toContain('not Google Cloud labels');
    expect(tags).not.toContain('AWS');
    tagged.unmount();
  });

  // The idle window advice and the heatmap read Google Cloud's request counts (plan 3), said estimated.
  it('shows the idle window advice and the requests heatmap, as AWS\'s', async () => {
    current = google;
    vi.mocked(api).mockClear();
    const wrapper = await mountView('operator');
    expect(wrapper.findComponent(IdleWindowCard).exists()).toBe(true);
    expect(wrapper.findComponent(RequestHeatmap).exists()).toBe(true);
    expect(wrapper.find('[data-test="gcp-requests"]').exists()).toBe(false);
    expect(vi.mocked(api).mock.calls.map(([path]) => String(path)).filter((path) => path.endsWith('/idle-window')).length).toBeGreaterThan(0);
    wrapper.unmount();
  });

  it('says the three notes of Google Cloud\'s prices in its cost note, which AWS\'s lacks', async () => {
    current = google;
    const wrapper = await mountView('operator');
    const note = wrapper.find('.dm-costs__note').text();
    expect(note).toContain('Google Cloud list prices of what its last nap stopped, Spot VMs at Spot prices');
    expect(note).toContain('Windows licenses are not counted');
    expect(note).toContain('a suspended VM\'s memory, which Google still bills, is subtracted');
    expect(note).toContain('Cloud SQL (MySQL and PostgreSQL) is priced for custom, shared-core and Enterprise Plus N tiers (others not priced)');
    wrapper.unmount();
  });

  it('links the load balancers\' list for a regional URL map, whose own page this dashboard cannot confirm', async () => {
    current = { ...google, urlMap: `${PROJECT}/regions/europe-west2/urlMaps/dormeto-lb`, lb: { kind: 'regional', region: 'europe-west2' } };
    const wrapper = await mountView('operator');
    expect(wrapper.find('[data-test="load-balancing"] a').attributes('href')).toBe('https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=dormeto-dev');
    wrapper.unmount();
  });

  it('builds the paths of the names the router\'s row gives: a global load balancer\'s map is linked by its page', async () => {
    current = { ...google, backendService: 'vm-demo', wakerBackendService: 'vm-demo-waker', urlMap: 'dormeto-lb' };
    delete current.lb;
    const wrapper = await mountView('operator');
    const card = wrapper.find('[data-test="load-balancing"]');
    expect(card.text()).toContain('vm-demo-waker');
    const lb = 'https://console.cloud.google.com/net-services/loadbalancing/details/http/dormeto-lb?project=dormeto-dev';
    expect(card.findAll('a').map((a) => a.attributes('href'))).toEqual([lb, lb, lb]);
    expect(card.find('a').attributes('title')).toBe(`${PROJECT}/global/backendServices/vm-demo`);
    wrapper.unmount();
  });

  it('has no target group, no targets, no ARN and no Terraform text, and says suspended, not hibernated', async () => {
    current = google;
    const wrapper = await mountView('operator');
    const text = wrapper.text();
    expect(wrapper.find('[data-test="hibernated"]').text()).toBe('suspended');
    expect(text).not.toMatch(/hibernat/i);
    expect(wrapper.find('[data-test="target"]').exists()).toBe(false);
    expect(text).not.toContain('Targets');
    expect(text).not.toMatch(/target group/i);
    expect(text).not.toMatch(/Terraform/);
    expect(wrapper.find('[data-test="hibernate"]').exists()).toBe(false);
    expect(text).toContain('Google Cloud list prices');
    expect(text).not.toContain('AWS list prices');
    wrapper.unmount();
  });

  it('shows the suspension setting in Google Cloud words and writes it as the same setting, with no EC2 or hibernation text', async () => {
    current = { ...google, hibernation: { hibernate: true, from: 'router', workload: null, router: true, manager: null, instances: [{ id: `${PROJECT}/zones/europe-west2-a/instances/vm-demo`, configured: true, hibernated: true }], freshBoot: false } };
    const wrapper = await mountView('operator');
    const card = wrapper.find('[data-test="hibernate"]');
    expect(card.text()).toContain('Suspend instead of stop');
    expect(card.text()).toContain('On, from the router');
    vi.mocked(api).mockClear();
    await card.find('[data-test="edit-hibernate"]').trigger('click');
    await flushPromises();
    const dialog = document.querySelector('.v-dialog')!;
    expect(dialog.textContent).toContain('Suspend instead of stop');
    expect(dialog.textContent).toContain('60 days');
    (dialog.querySelector('input[type="radio"][value="on"]') as HTMLInputElement).click();
    await flushPromises();
    ([...document.querySelectorAll<HTMLElement>('.v-dialog button')].find((b) => b.textContent?.trim() === 'Save'))!.click();
    await flushPromises();
    const put = vi.mocked(api).mock.calls.find((c) => (c[1] as RequestInit | undefined)?.method === 'PUT')!;
    expect(put[0]).toBe('/workloads/dmtr-dev/5cdfbf844b925bf8/settings');
    expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({ hibernate: true });
    expect(wrapper.text().match(/.{0,25}(EC2|hibernat).{0,25}/i)?.[0]).toBeUndefined();
    expect(dialog.textContent).not.toMatch(/EC2|hibernat/i);
    wrapper.unmount();
  });

  it('lets an operator rename, tag and set it: the CLI onboarded it, unlike a Terraform workload', async () => {
    current = google;
    const admin = await mountView('admin');
    expect(admin.find('[data-test="edit-tags"]').exists()).toBe(true);
    expect(admin.find('[data-test="tags-terraform"]').exists()).toBe(false);
    expect(await openActions(admin)).toEqual(['Wake', 'Nap', 'Pause', 'Rename', 'Exclude', 'Offboard']);
    admin.unmount();
    current = { ...google, settingsFrom: { idleMinutes: 'workload' } };
    const operator = await mountView('operator');
    expect(operator.find('[data-test="edit-settings"]').exists()).toBe(true);
    operator.unmount();
  });

  it('offers Exclude (its backend service\'s path) and Offboard for a VM workload, and a viewer neither', async () => {
    current = google;
    // The menus an earlier test left open in the document (unmounted with them open).
    document.querySelectorAll('[data-test="action"]').forEach((item) => item.closest('.v-overlay')?.remove());
    const operator = await mountView('operator');
    expect(await openActions(operator)).toEqual(['Wake', 'Nap', 'Pause', 'Rename', 'Exclude', 'Offboard']);
    expect(operator.find('[data-test="gcp-offboard"]').exists()).toBe(false);
    vi.mocked(api).mockClear();
    const item = (title: string) => [...document.querySelectorAll<HTMLElement>('[data-test="action"]')].find((i) => i.textContent?.trim() === title)!;
    item('Exclude').click();
    await flushPromises();
    const dialog = document.querySelector('.v-dialog')!;
    expect(dialog.textContent).toContain('Backend service vm-demo (this workload)');
    const reason = dialog.querySelector('input[type="text"]') as HTMLInputElement;
    reason.value = 'maintenance';
    reason.dispatchEvent(new Event('input'));
    await flushPromises();
    [...document.querySelectorAll<HTMLElement>('.v-dialog button')].find((b) => b.textContent?.trim() === 'Exclude')!.click();
    await flushPromises();
    const post = vi.mocked(api).mock.calls.find((c) => c[0] === '/exclusions')!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toMatchObject({ target: { kind: 'target-group', path: `${PROJECT}/global/backendServices/vm-demo` }, workload: { router: 'dmtr-dev', id: '5cdfbf844b925bf8' } });
    operator.unmount();
    const viewer = await mountView('viewer');
    expect(viewer.text()).not.toContain('Offboard');
    viewer.unmount();
  });

  it('starts the offboarding of a VM workload through the operations', async () => {
    current = google;
    document.querySelectorAll('[data-test="action"]').forEach((item) => item.closest('.v-overlay')?.remove());
    const operator = await mountView('operator');
    await openActions(operator);
    vi.mocked(api).mockClear();
    [...document.querySelectorAll<HTMLElement>('[data-test="action"]')].find((i) => i.textContent?.trim() === 'Offboard')!.click();
    await flushPromises();
    [...document.querySelectorAll<HTMLElement>('.v-dialog button')].find((b) => b.textContent?.trim() === 'Offboard')!.click();
    await flushPromises();
    const post = vi.mocked(api).mock.calls.find((c) => c[0] === '/operations')!;
    expect(JSON.parse(String((post[1] as RequestInit).body))).toEqual({ type: 'offboard', router: 'dmtr-dev', workloadId: '5cdfbf844b925bf8' });
    operator.unmount();
  });

  // A forced offboarding (the API's `force: true`): the choice is in the confirmation, for a workload that is not awake.
  it('offers to force the offboarding of a workload that is not awake: a box in the confirmation saying its backends stay down; ticked, the operation is asked with force', async () => {
    // An earlier test's answers stay in place: this one's, with the operation a start answers.
    vi.mocked(api).mockImplementation((async (path: string) => (path === '/operations' ? { operation: { id: 'op-9' } } : structuredClone(current))) as never);
    const confirmation = async (fixture: Record<string, unknown>) => {
      current = fixture;
      document.querySelectorAll('[data-test="action"]').forEach((item) => item.closest('.v-overlay')?.remove());
      const wrapper = await mountView('operator');
      await openActions(wrapper);
      vi.mocked(api).mockClear();
      [...document.querySelectorAll<HTMLElement>('[data-test="action"]')].find((i) => i.textContent?.trim() === 'Offboard')!.click();
      await flushPromises();
      const dialog = [...document.querySelectorAll<HTMLElement>('.v-dialog.v-overlay--active')].at(-1)!;
      const start = async () => {
        [...dialog.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent?.trim() === 'Offboard')!.click();
        await flushPromises();
        return JSON.parse(String((vi.mocked(api).mock.calls.find((c) => c[0] === '/operations')![1] as RequestInit).body)) as Record<string, unknown>;
      };
      return { wrapper, dialog, box: dialog.querySelector<HTMLInputElement>('[data-test="offboard-force"] input'), start };
    };
    for (const fixture of [google, { ...status, state: 'FAILED' }, { ...status, state: 'ASLEEP' }]) {
      const down = await confirmation(fixture);
      const words = cloudWords(fixture === google ? 'gcp' : 'aws');
      expect(down.dialog.querySelector('[data-test="offboard-force"]')!.textContent).toContain('Do not wake it first (force)');
      expect(down.dialog.textContent).toContain('Its backends stay down: the operation names each one and what to put back.');
      expect(down.box!.checked).toBe(false);
      expect([down.dialog.textContent!.includes(words.offboarding), down.dialog.textContent!.includes('is woken')]).toEqual([true, true]);
      down.box!.click();
      await flushPromises();
      // Ticked, the confirmation no longer says the workload is woken.
      expect([down.dialog.textContent!.includes(words.offboardingForced), down.dialog.textContent!.includes('is woken')]).toEqual([true, false]);
      expect(await down.start()).toEqual({ type: 'offboard', router: 'dmtr-dev', workloadId: '5cdfbf844b925bf8', force: true });
      expect(down.wrapper.text()).toContain('Offboarding started (operation op-9): the workload is not woken, its instrumentation is removed and its backends stay down.');
      down.wrapper.unmount();
    }
    // An AWS Kubernetes workload's replicas are given back by a forced offboarding: its pods start, and the sentences say so.
    const pods = await confirmation({ ...status, state: 'ASLEEP', backends: [{ kind: 'k8s', id: 'dev-eks/shop/Deployment/web', status: 'stopped', cluster: 'dev-eks', replicas: 2, keda: false, switch: 'ingress' }] });
    expect(pods.dialog.textContent).toContain('Its replicas are given back, so its pods start again; what else its nap stopped stays down, and the operation names it and what to put back.');
    expect(pods.dialog.textContent).not.toContain('Its backends stay down');
    pods.box!.click();
    await flushPromises();
    expect(await pods.start()).toMatchObject({ force: true });
    expect(pods.wrapper.text()).toContain('Offboarding started (operation op-9): the workload is not woken, its instrumentation is removed and its replicas are given back.');
    pods.wrapper.unmount();
    // Awake: nothing to force, and the request as before.
    const awake = await confirmation(status);
    expect([awake.box, awake.dialog.textContent!.includes('stay down')]).toEqual([null, false]);
    expect(await awake.start()).toEqual({ type: 'offboard', router: 'dmtr-dev', workloadId: '5cdfbf844b925bf8' });
    expect(awake.wrapper.text()).toContain('Offboarding started (operation op-9): the workload is woken, then its instrumentation removed.');
    awake.wrapper.unmount();
    // The box is forgotten with its confirmation: ticked then cancelled, the next offboarding is not forced.
    const cancelled = await confirmation({ ...status, state: 'ASLEEP' });
    cancelled.box!.click();
    await flushPromises();
    [...cancelled.dialog.querySelectorAll<HTMLElement>('button')].find((b) => b.textContent?.trim() === 'Cancel')!.click();
    await flushPromises();
    [...document.querySelectorAll<HTMLElement>('[data-test="action"]')].find((i) => i.textContent?.trim() === 'Offboard')!.click();
    await flushPromises();
    const again = [...document.querySelectorAll<HTMLElement>('.v-dialog.v-overlay--active')].at(-1)!;
    expect(again.querySelector<HTMLInputElement>('[data-test="offboard-force"] input')!.checked).toBe(false);
    cancelled.wrapper.unmount();
    current = status;
  });

  it('gives a workload whose onboarding turned request logs on the CLI\'s command, not Offboard (the operation\'s locate refuses it)', async () => {
    current = { ...google, requestLogs: { before: { enable: false, sampleRate: 0 } } };
    document.querySelectorAll('[data-test="action"]').forEach((item) => item.closest('.v-overlay')?.remove());
    const operator = await mountView('operator');
    expect(await openActions(operator)).not.toContain('Offboard');
    const card = operator.find('[data-test="gcp-offboard"]');
    expect(card.text()).toContain('request logs');
    expect(card.text()).not.toContain('GKE');
    expect(card.text()).toContain('dormeto gcp workloads offboard 5cdfbf844b925bf8 --project dormeto-dev --region europe-west2');
    operator.unmount();
  });

  it('gives a GKE workload the CLI\'s command, not Offboard (the API refuses it)', async () => {
    current = { ...google, backends: [{ kind: 'k8s', id: 'gke/demo/Deployment/web', status: 'stopped', cluster: 'gke', namespace: 'demo', owner: { kind: 'Deployment', name: 'web' }, replicas: 1, keda: false, switch: 'ingress' }] };
    document.querySelectorAll('[data-test="action"]').forEach((item) => item.closest('.v-overlay')?.remove());
    const operator = await mountView('operator');
    expect(await openActions(operator)).not.toContain('Offboard');
    expect(operator.find('[data-test="gcp-offboard"]').text()).toContain('dormeto gcp workloads offboard 5cdfbf844b925bf8 --project dormeto-dev --region europe-west2');
    operator.unmount();
  });
});
