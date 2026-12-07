// A workload's fallback types after its onboarding (router 0.46.0: the `settings` action takes `fallbackInstanceTypes` on both
// clouds): the field of the onboarding dialog in the workload's settings dialog, for the kinds the onboarding offers it for,
// in its cloud's words; what the dialog sends; the list on the workload's view; the demo's API.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';
import FallbackTypesField from '../src/components/FallbackTypesField.vue';
import OnboardDialog from '../src/components/OnboardDialog.vue';
import WorkloadSettingsDialog from '../src/components/WorkloadSettingsDialog.vue';
import WorkloadView from '../src/views/WorkloadView.vue';
import { cloudWords } from '../src/cloud-words';
import { fallbackTypesOf, fallbackTypesRule, takesFallbackTypes } from '../src/fallback-types';
import { useSession } from '../src/stores/session';
import type { WorkloadStatus } from '../src/types';

let current: Record<string, unknown> = {};
let refusal = '';
const puts: [string, unknown][] = [];
// The demo's API refuses with the real ApiError.
vi.mock('../src/api', async (original) => ({
  ...await original<typeof import('../src/api')>(),
  api: vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      puts.push([path, JSON.parse(String(init.body))]);
      if (refusal) throw new Error(refusal);
      return {};
    }
    if (path === '/settings/types') return { types: [], builtIn: ['instance'] };
    if (path.startsWith('/operations')) return { operations: [] };
    return structuredClone(current);
  }),
}));
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Object.defineProperty(window, 'visualViewport', {
  configurable: true,
  value: { width: 1280, height: 800, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
});
const plugins = () => [createVuetify({ components, directives })];
const mounted: ReturnType<typeof mount>[] = [];
afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount();
  puts.length = 0;
  refusal = '';
});

const FIELD = '[data-test="setting-fallbackInstanceTypes"]';
const field = () => document.querySelector(`${FIELD} input`) as HTMLInputElement | null;
const label = () => document.querySelector(`${FIELD} label`)?.textContent ?? null;
async function type(value: string) {
  const el = field()!;
  el.value = value;
  el.dispatchEvent(new Event('input'));
  await flushPromises();
}
const save = async () => {
  (document.querySelector('[data-test="save-settings"]') as HTMLButtonElement).click();
  await flushPromises();
};
const problem = () => document.querySelector('[data-test="settings-problem"]')?.textContent?.trim() ?? null;

// An HTTP workload of the manager's, behind an instance, with the settings' sources a router 0.37.0 or later says.
const HTTP = {
  settings: { idleMinutes: 30, waitSeconds: 60, drainSeconds: 30, wakeTimeoutSeconds: 300, maxHolders: 100, failedRetrySeconds: 60 },
  settingsFrom: { idleMinutes: 'default', waitSeconds: 'default', drainSeconds: 'default', wakeTimeoutSeconds: 'default', maxHolders: 'default', failedRetrySeconds: 'default', wakeMode: 'default' },
  type: { name: 'instance', from: 'backends' }, wakeMode: 'any', noWakeRules: [], wakeRules: [], backends: [{ kind: 'instance', id: 'i-0aaa', status: 'running' }],
};
const STANDALONE = {
  kind: 'standalone', settings: { idleMinutes: 120, wakeTimeoutSeconds: 600, idleCpuPercent: 5, idleNetworkBytes: 'off', idleMetric: 'off' },
  settingsFrom: { idleMinutes: 'default', wakeTimeoutSeconds: 'default', idleCpuPercent: 'default', idleNetworkBytes: 'default', idleMetric: 'default' },
  type: { name: 'instance', from: 'backends' }, wakeMode: 'any', noWakeRules: [], wakeRules: [],
};
async function openSettings(status: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  setActivePinia(createPinia());
  const w = mount(WorkloadSettingsDialog, { props: { modelValue: false, subject: 'shop', status: status as never, ...extra }, attachTo: document.body, global: { plugins: plugins() } });
  mounted.push(w);
  await w.setProps({ modelValue: true });
  await flushPromises();
  return w;
}

describe('the fallback types\' text, rule and kinds', () => {
  it('reads a comma-separated text as a list, in its order', () => {
    expect(fallbackTypesOf(' t3a.medium, m6i.large ,, ')).toEqual(['t3a.medium', 'm6i.large']);
    expect(fallbackTypesOf('')).toEqual([]);
  });

  it('takes at most 5 types of the cloud, each once, and says the cloud\'s rule otherwise', () => {
    expect(fallbackTypesRule([], 'aws')).toBe(true);
    expect(fallbackTypesRule(['t3a.medium', 'm6i.large'], 'aws')).toBe(true);
    expect(fallbackTypesRule(['e2-medium', 'n2-standard-4'], 'gcp')).toBe(true);
    for (const bad of [['e2-medium'], ['t3a medium'], ['t3a.medium', 't3a.medium'], ['a1.b', 'a2.b', 'a3.b', 'a4.b', 'a5.b', 'a6.b']]) expect(fallbackTypesRule(bad, 'aws'), bad.join()).toBe(cloudWords('aws').fallbacksRule);
    for (const bad of [['t3a.medium'], ['e2-medium-'], ['e2-medium', 'e2-medium']]) expect(fallbackTypesRule(bad, 'gcp'), bad.join()).toBe(cloudWords('gcp').fallbacksRule);
  });

  it('is offered as the onboarding offers it: a standalone instance or group; an HTTP workload on Google Cloud, and on AWS but for a Kubernetes one', () => {
    const offered = (resource: string | null, cloud: 'aws' | 'gcp', kubernetes = false) => takesFallbackTypes({ resource, cloud, kubernetes });
    expect([offered('instance', 'aws'), offered('asg', 'gcp'), offered('ecs', 'aws'), offered('rds-instance', 'aws'), offered('cloudsql-instance', 'gcp')]).toEqual([true, true, false, false, false]);
    expect([offered(null, 'aws'), offered(null, 'aws', true), offered(null, 'gcp'), offered(null, 'gcp', true)]).toEqual([true, false, true, true]);
  });
});

describe('the fallback types\' field', () => {
  it('is the onboarding dialog\'s own field: one component, its label marked optional there, its hint and rule the cloud\'s', async () => {
    setActivePinia(createPinia());
    useSession().role = 'operator';
    const w = mount(OnboardDialog, { props: { modelValue: false, title: 'shop', defaultName: 'shop', cloud: 'gcp', routers: [{ name: 'r', region: 'europe-west2' }] }, attachTo: document.body, global: { plugins: plugins() } });
    mounted.push(w);
    await w.setProps({ modelValue: true });
    await flushPromises();
    const onboarding = w.findComponent(FallbackTypesField);
    expect(onboarding.props()).toMatchObject({ cloud: 'gcp', optional: true });
    const text = onboarding.findComponent(components.VTextField);
    expect([text.props('label'), text.props('hint')]).toEqual(['Fallback machine types (optional)', cloudWords('gcp').fallbacksHint]);
  });
});

describe('a workload\'s settings dialog', () => {
  it('shows an AWS workload\'s list in the onboarding\'s field, in its order, and sends a changed one as fallbackInstanceTypes', async () => {
    const w = await openSettings({ ...HTTP, cloud: 'aws', fallbackInstanceTypes: ['t3a.medium', 'm5.large'] });
    expect(w.findComponent(FallbackTypesField).props()).toMatchObject({ cloud: 'aws', optional: false });
    expect([label(), field()!.value]).toEqual(['Fallback instance types', 't3a.medium, m5.large']);
    expect(document.querySelector(FIELD)!.textContent).toContain(cloudWords('aws').fallbacksHint);
    await type('m6i.large,t3a.medium');
    await save();
    expect(w.emitted('submit')).toEqual([[{ fallbackInstanceTypes: ['m6i.large', 't3a.medium'] }]]);
  });

  it('sends an empty list when the field is emptied, nothing when the list is as it was, and the list beside another setting changed', async () => {
    const w = await openSettings({ ...HTTP, cloud: 'aws', fallbackInstanceTypes: ['t3a.medium'] });
    // The same list written another way is no change: the dialog closes.
    await type(' t3a.medium ');
    await save();
    expect([w.emitted('submit'), w.emitted('update:modelValue')!.at(-1)]).toEqual([undefined, [false]]);
    await type('');
    await save();
    expect(w.emitted('submit')).toEqual([[{ fallbackInstanceTypes: [] }]]);
    const idle = document.querySelector('[data-test="setting-idleMinutes"] input') as HTMLInputElement;
    idle.value = '45';
    idle.dispatchEvent(new Event('input'));
    await type('m5.large');
    await save();
    expect(w.emitted('submit')!.at(-1)).toEqual([{ idleMinutes: 45, fallbackInstanceTypes: ['m5.large'] }]);
  });

  it('a workload with no list has an empty field, and one never touched sends nothing of it', async () => {
    const w = await openSettings({ ...HTTP, cloud: 'aws' });
    expect(field()!.value).toBe('');
    const idle = document.querySelector('[data-test="setting-idleMinutes"] input') as HTMLInputElement;
    idle.value = '45';
    idle.dispatchEvent(new Event('input'));
    await flushPromises();
    await save();
    expect(w.emitted('submit')).toEqual([[{ idleMinutes: 45 }]]);
  });

  // The view's poll refreshes the status under an open dialog: what changed is what the person changed since the dialog opened,
  // never the difference with a list someone else set meanwhile.
  it('a list set elsewhere while the dialog is open is not wiped by saving another setting, nor sent back when it changed elsewhere', async () => {
    const setIdle = async () => {
      const idle = document.querySelector('[data-test="setting-idleMinutes"] input') as HTMLInputElement;
      idle.value = '45';
      idle.dispatchEvent(new Event('input'));
      await flushPromises();
    };
    // Opened with no list; someone sets one; the idle window alone is saved.
    const empty = await openSettings({ ...HTTP, cloud: 'aws' });
    await empty.setProps({ status: { ...HTTP, cloud: 'aws', fallbackInstanceTypes: ['t3a.medium'] } as never });
    await flushPromises();
    expect(field()!.value).toBe('');
    await setIdle();
    await save();
    expect(empty.emitted('submit')).toEqual([[{ idleMinutes: 45 }]]);
    empty.unmount();
    mounted.pop();
    // Opened with a list; it is changed elsewhere; another setting is saved: the list the dialog still shows is not sent.
    const listed = await openSettings({ ...HTTP, cloud: 'aws', fallbackInstanceTypes: ['t3a.medium'] });
    await listed.setProps({ status: { ...HTTP, cloud: 'aws', fallbackInstanceTypes: ['m5.large', 'm6i.large'] } as never });
    await flushPromises();
    expect(field()!.value).toBe('t3a.medium');
    await setIdle();
    await save();
    expect(listed.emitted('submit')).toEqual([[{ idleMinutes: 45 }]]);
    // What the person then changes in the field is sent, whatever the status says by now.
    await type('m5.large, m6i.large');
    await save();
    expect(listed.emitted('submit')!.at(-1)).toEqual([{ idleMinutes: 45, fallbackInstanceTypes: ['m5.large', 'm6i.large'] }]);
  });

  it('refuses a list that is not its cloud\'s, in the cloud\'s rule, as its other problems are shown, and sends nothing', async () => {
    const aws = await openSettings({ ...HTTP, cloud: 'aws' });
    await type('e2-medium');
    await save();
    expect([problem(), aws.emitted('submit')]).toEqual([cloudWords('aws').fallbacksRule, undefined]);
    aws.unmount();
    mounted.pop();
    const google = await openSettings({ ...HTTP, cloud: 'gcp', account: 'dormeto-dev' });
    expect(label()).toBe('Fallback machine types');
    await type('e2-medium, e2-medium');
    await save();
    expect([problem(), google.emitted('submit')]).toEqual([cloudWords('gcp').fallbacksRule, undefined]);
    await type('e2-medium, n2-standard-4');
    await save();
    expect(google.emitted('submit')).toEqual([[{ fallbackInstanceTypes: ['e2-medium', 'n2-standard-4'] }]]);
  });

  it('shows the router\'s problems as it shows the others\'', async () => {
    const said = 'fallback machine type e2-medium does not exist in zone europe-west2-b, where VM vm-a is: name a type of that zone';
    await openSettings({ ...HTTP, cloud: 'gcp', account: 'dormeto-dev' }, { error: said });
    expect(problem()).toBe(said);
  });

  it('has the field for the kinds the onboarding offers it for only', async () => {
    const shown = async (status: Record<string, unknown>) => {
      const w = await openSettings(status);
      const there = field() !== null;
      w.unmount();
      mounted.pop();
      return there;
    };
    const backends = (kind: string, companion = false) => [{ kind, id: 'x', status: 'running', ...(companion ? { companion: true } : {}) }];
    // An HTTP workload: AWS's but a Kubernetes one; Google Cloud's always (its router refuses a managed group's and GKE pods' in its words).
    expect(await shown({ ...HTTP, cloud: 'aws', backends: backends('ecs') })).toBe(true);
    expect(await shown({ ...HTTP, cloud: 'aws', backends: backends('k8s') })).toBe(false);
    expect(await shown({ ...HTTP, cloud: 'gcp', account: 'dormeto-dev', backends: backends('k8s') })).toBe(true);
    // A standalone workload: an instance or a group, on either cloud; never a database's or an ECS service's.
    expect(await shown({ ...STANDALONE, cloud: 'aws', backends: backends('instance') })).toBe(true);
    expect(await shown({ ...STANDALONE, cloud: 'gcp', account: 'dormeto-dev', backends: backends('asg') })).toBe(true);
    expect(await shown({ ...STANDALONE, cloud: 'aws', backends: backends('ecs') })).toBe(false);
    expect(await shown({ ...STANDALONE, cloud: 'aws', backends: backends('rds-instance') })).toBe(false);
    // Its companion database is not its resource.
    expect(await shown({ ...STANDALONE, cloud: 'aws', backends: [...backends('rds-instance', true), ...backends('instance')] })).toBe(true);
  });
});

describe('a workload\'s view', () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
  const STATUS = {
    workloadId: 'shop', name: 'shop', url: null, router: { version: '0.46.0', build: 'b' }, state: 'AWAKE', source: 'manager',
    updatedAt: minutesAgo(5), awakeSince: minutesAgo(35), wakeStartedAt: minutesAgo(36), failedAt: null, wakeCount: 2, holders: 0, pendingWake: false,
    pauses: [], drift: [], lastRequestAt: minutesAgo(40), nap: null, route: 'app', rules: [], issues: [], ignoredTargets: [], recommendations: [], targets: [], stats: null, ipLists: [], ...HTTP,
  };
  async function view(status: Record<string, unknown>, role: 'operator' | 'viewer' = 'operator') {
    current = status;
    setActivePinia(createPinia());
    useSession().role = role;
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads/:router/:id', component: WorkloadView }] });
    await router.push('/workloads/dmtr-dev/shop');
    const w = mount(WorkloadView, { props: { router: 'dmtr-dev', id: 'shop' }, attachTo: document.body, global: { plugins: [...plugins(), router] } });
    mounted.push(w);
    await flushPromises();
    return w;
  }

  it('says the workload\'s fallback types in its cloud\'s words, in their order, and nothing without any', async () => {
    const aws = await view({ ...STATUS, cloud: 'aws', fallbackInstanceTypes: ['t3a.medium', 'm5.large'] });
    expect(aws.find('[data-test="fallback-types"]').text().replace(/\s+/g, ' ')).toBe('Fallback instance types t3a.medium, m5.large');
    const google = await view({ ...STATUS, cloud: 'gcp', account: 'dormeto-dev', fallbackInstanceTypes: ['e2-medium'] });
    expect(google.find('[data-test="fallback-types"]').text().replace(/\s+/g, ' ')).toBe('Fallback machine types e2-medium');
    expect((await view({ ...STATUS, cloud: 'aws' })).find('[data-test="fallback-types"]').exists()).toBe(false);
  });

  it('saves the list through the workload\'s settings, and keeps the dialog open on the router\'s problems', async () => {
    const w = await view({ ...STATUS, cloud: 'gcp', account: 'dormeto-dev', fallbackInstanceTypes: ['e2-medium'] });
    await w.find('[data-test="edit-settings"]').trigger('click');
    await flushPromises();
    expect(field()!.value).toBe('e2-medium');
    refusal = 'fallback machine types are for VMs of unmanaged instance groups: a managed group\'s machine type is its template\'s';
    await type('e2-medium, n2-standard-4');
    await save();
    expect(puts).toEqual([['/workloads/dmtr-dev/shop/settings', { fallbackInstanceTypes: ['e2-medium', 'n2-standard-4'] }]]);
    expect(problem()).toBe(refusal);
    refusal = '';
    await save();
    expect(puts).toHaveLength(2);
    expect(w.text()).toContain('Settings saved');
  });
});

describe('the demo\'s API', () => {
  type Status = WorkloadStatus & { fallbackInstanceTypes?: string[] };
  const put = async (path: string, body: unknown) => {
    const { mockApi } = await vi.importActual<typeof import('../src/mock')>('../src/mock');
    return mockApi(`${path}/settings`, { method: 'PUT', body: JSON.stringify(body) }).catch((e: unknown) => e) as Promise<Record<string, any>>;
  };
  const get = async <T>(path: string) => (await vi.importActual<typeof import('../src/mock')>('../src/mock')).mockApi(path) as Promise<T>;
  const VM = '/workloads/dmtr-dormeto-dev-europe-west2/vm-demo';

  it('takes a Google Cloud workload\'s list, shows it on its status with what it does to the suspension, and removes it with an empty one', async () => {
    expect('fallbackInstanceTypes' in await get<Status>(VM)).toBe(false);
    const set = await put(VM, { fallbackInstanceTypes: ['e2-standard-2', 'e2-medium'] });
    expect([set.level, set.settings]).toEqual(['workload', { fallbackInstanceTypes: ['e2-standard-2', 'e2-medium'] }]);
    const after = await get<Status>(VM);
    expect([after.fallbackInstanceTypes, after.hibernation?.from, after.hibernation?.hibernate]).toEqual([['e2-standard-2', 'e2-medium'], 'fallback-types', false]);
    await put(VM, { fallbackInstanceTypes: [] });
    const removed = await get<Status>(VM);
    expect(['fallbackInstanceTypes' in removed, removed.hibernation?.from === 'fallback-types']).toEqual([false, false]);
  });

  it('refuses a list the API refuses, in the API\'s words for the workload\'s cloud, and an AWS Terraform workload\'s in the router\'s', async () => {
    const field = 'settings: fallbackInstanceTypes';
    for (const [value, message] of [
      [null, `${field}: must be a list of at most 5 machine types, such as e2-medium`], [['t3a.medium'], `${field}: "t3a.medium" is not a machine type name`],
      [['e2-medium', 'e2-medium'], `${field}: e2-medium is named twice`],
    ] as const) {
      const refused = await put(VM, { fallbackInstanceTypes: value });
      expect([refused.status, refused.message], JSON.stringify(value)).toEqual([400, message]);
    }
    const { workloads } = await get<{ workloads: { router: string; workloadId: string; cloud?: string; kind?: string }[] }>('/workloads');
    const statuses = await Promise.all(workloads.filter((w) => w.cloud !== 'gcp' && w.kind !== 'standalone').slice(0, 40).map(async (w) => ({ path: `/workloads/${w.router}/${w.workloadId}`, status: await get<Status>(`/workloads/${w.router}/${w.workloadId}`) })));
    const managed = statuses.find((s) => s.status.source === 'manager' && s.status.settingsFrom)!;
    const bad = await put(managed.path, { fallbackInstanceTypes: ['e2-medium'] });
    expect([bad.status, bad.message]).toEqual([400, `${field}: must be a list of at most 5 EC2 instance types, such as t3a.medium`]);
    expect((await put(managed.path, { fallbackInstanceTypes: ['t3a.medium'] })).settings).toEqual({ fallbackInstanceTypes: ['t3a.medium'] });
    expect((await get<Status>(managed.path)).fallbackInstanceTypes).toEqual(['t3a.medium']);
    const terraform = statuses.find((s) => s.status.source === 'terraform' && s.status.settingsFrom);
    if (!terraform) throw new Error('the demo has no Terraform workload on a router that knows the levels');
    const refused = await put(terraform.path, { fallbackInstanceTypes: ['t3a.medium'] });
    expect([refused.status, refused.message]).toEqual([409, `workload ${terraform.status.workloadId} was written by Terraform: set fallback_instance_types in its workload module`]);
  });
});
