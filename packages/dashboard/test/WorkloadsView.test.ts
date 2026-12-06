import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';
import WorkloadsView from '../src/views/WorkloadsView.vue';
import StateBar from '../src/components/StateBar.vue';
import { useSession } from '../src/stores/session';
import { barSavings } from '../src/costs';
import { exactTime } from '../src/format';
import { download, PDF_COLUMNS_MAX } from '../src/table-export';
import DmTable from '../src/components/DmTable.vue';
import { expectEveryColumnSaid } from './table-columns';

const paths: string[] = [];
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Object.defineProperty(window, 'visualViewport', {
  configurable: true,
  value: { width: 1280, height: 800, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
});
const SHOP = {
  router: 'dmt-dev', workloadId: 'a4dffc5bf369a297', name: 'Shop', summary: 'Storefront of the shop team', account: '111122223333', region: 'eu-west-1', state: 'ASLEEP', url: null, wakeMode: 'browser',
  wakeCount: 3, awakeSince: null, wakeStartedAt: null, failedAt: null, updatedAt: null, pendingWake: false, backends: ['asg', 'rds-instance'],
  idleHours7d: 150, requests7d: 12, costs: { baseline: { kind: 'always' }, from: '2026-09-09T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', napAt: null, savedShare: 0.8, items: [], saved: { usd: 0, hours: 0, unpricedHours: 0 } }, states7d: { from: '2026-10-02T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', totals: { ASLEEP: 500_000, AWAKE: 104_800 } },
};
const FLEET = {
  workloads: 2, computedAt: new Date(Date.now() - 12 * 60_000).toISOString(), cacheMinutes: 60,
  states7d: { from: '2026-10-02T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', totals: { ASLEEP: 1_000_000, AWAKE: 209_600 } },
  costs: { baseline: { kind: 'always' }, saved: { usd: 41.5, hours: 1200, unpricedHours: 0 }, hourly: 0.12, monthly: 70.08, priced: 2 },
};
// A Google Cloud workload: its router is named dmtr-<project>-<region>, its account is the project.
const DEMO_VM = {
  ...SHOP, router: 'dmtr-dormeto-dev-europe-west2', workloadId: 'b5eed0c6a470b3a8', name: 'Demo VM', summary: undefined, cloud: 'gcp', account: 'dormeto-dev', region: 'europe-west2', backends: ['instance', 'cloudsql-instance'],
};
let rows: unknown[] = [SHOP];
vi.mock('../src/api', () => ({ api: vi.fn(async (path: string) => { paths.push(path); return path === '/workloads/states' ? FLEET : { workloads: rows, total: rows.length, errors: [] }; }) }));
vi.mock('../src/table-export', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/table-export')>()), download: vi.fn() }));
const listPath = () => paths.find((p) => p.startsWith('/workloads?'))!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Workloads view, both clouds', () => {
  it('marks each workload with its cloud, and names its owner an account (AWS) or a project (Google Cloud)', async () => {
    rows = [SHOP, DEMO_VM];
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }, { path: '/routers/:name', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { attachTo: document.body, global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    rows = [SHOP];
    paths.length = 0;
    const headers = wrapper.findAll('thead th').map((th) => th.text());
    const [aws, gcp] = wrapper.findAll('tbody tr').map((tr) => tr.findAll('td')[0]!);
    expect(aws!.find('[data-test="cloud-mark"]').attributes('aria-label')).toBe('AWS account');
    expect(gcp!.find('[data-test="cloud-mark"]').attributes('aria-label')).toBe('Google Cloud project');
    expect(gcp!.find('[data-test="cloud-mark"]').attributes('data-cloud')).toBe('gcp');
    // Vuetify hides an icon from screen readers unless told otherwise: the mark must be read.
    for (const cell of [aws!, gcp!]) expect(cell.find('[data-test="cloud-mark"]').attributes('aria-hidden')).not.toBe('true');
    expect([aws!.text(), gcp!.text()]).toEqual(['111122223333', 'dormeto-dev']);
    // The Google Cloud kinds are Material Design icons with the Google Cloud names; AWS's keep their product icons.
    const backend = wrapper.findAll('tbody tr')[1]!.findAll('td')[headers.indexOf('Backend')]!;
    expect(backend.findAll('[aria-label]').map((e) => e.attributes('aria-label'))).toEqual(['Compute Engine VM', 'Cloud SQL instance']);
    expect(backend.findAll('img')).toHaveLength(0);
    expect(wrapper.findAll('tbody tr')[1]!.find('a')?.text()).toBe('Demo VM');
    wrapper.unmount();
  });
});

describe('Workloads view', () => {
  it('lists the workloads of one router in one state when the address names them, and shows the filter', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }] });
    await router.push('/workloads?router=dmt-dev&state=ASLEEP');
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components }), pinia, router] } });
    await flushPromises();
    const query = new URLSearchParams(listPath().split('?')[1]);
    expect(query.get('router')).toBe('dmt-dev');
    expect(query.get('state')).toBe('ASLEEP');
    expect(wrapper.text()).toContain('dmt-dev');
    expect(wrapper.text().toLowerCase()).toContain('asleep');
    wrapper.unmount();
  });

  it('links each workload\'s router to it in Routers (user request)', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }, { path: '/routers/:name', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components }), pinia, router] } });
    await flushPromises();
    const headers = wrapper.findAll('thead th').map((th) => th.text());
    const link = wrapper.findAll('tbody tr')[0]!.findAll('td')[headers.indexOf('Router')]!.find('a');
    expect([link.text(), link.attributes('href')]).toEqual(['dmt-dev', '/routers/dmt-dev']);
    wrapper.unmount();
  });

  it('shows the description\'s first line, muted, under the name of a workload that has one', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components }), pinia, router] } });
    await flushPromises();
    const line = wrapper.find('tbody tr [data-test="summary"]');
    expect(line.text()).toBe('Storefront of the shop team');
    expect(line.attributes('title')).toBe('Storefront of the shop team');
    wrapper.unmount();
  });

  it('shows the AWS account of each workload in the first column', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components }), pinia, router] } });
    await flushPromises();
    expect(wrapper.findAll('thead th')[0]!.text()).toBe('Account or project');
    expect(wrapper.findAll('tbody tr')[0]!.findAll('td')[0]!.text()).toBe('111122223333');
    wrapper.unmount();
  });

  it('shows the kinds of each workload\'s backends as icons, each explained in a tooltip', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { attachTo: document.body, global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    const headers = wrapper.findAll('thead th').map((th) => th.text());
    const cell = wrapper.findAll('tbody tr')[0]!.findAll('td')[headers.indexOf('Backend')]!;
    expect(headers.indexOf('Backend')).toBe(headers.indexOf('Workload') + 1);
    expect(cell.findAll('img').map((img) => img.attributes('alt'))).toEqual(['Auto Scaling group', 'RDS instance']);
    await cell.find('[aria-label="Auto Scaling group"]').trigger('mouseenter');
    await new Promise((r) => setTimeout(r, 300));
    expect(document.body.textContent).toContain('Auto Scaling group: its instances are started and stopped through the group');
    wrapper.unmount();
  });

  it('shows each workload\'s time in each state over 7 days, with its idle hours, asking the page with them (user request)', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }] });
    await router.push('/workloads');
    paths.length = 0;
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    const query = new URLSearchParams(listPath().split('?')[1]);
    expect([query.get('idle'), query.get('states')]).toEqual(['1', '1']);
    const headers = wrapper.findAll('thead th').map((th) => th.text());
    expect(headers).not.toContain('Idle (7 days)');
    const cell = wrapper.findAll('tbody tr')[0]!.findAll('td')[headers.indexOf('Last 7 days')]!;
    expect(cell.findComponent(StateBar).props()).toMatchObject({ states: SHOP.states7d, idleHours7d: 150, requests7d: 12, savings: barSavings(SHOP.costs as never) });
    wrapper.unmount();
  });

  it('tells a row\'s bar when its idle hours were read, when the API says so', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }] });
    await router.push('/workloads');
    rows = [{ ...SHOP, idleReadAt: '2026-10-01T12:00:00.000Z' }, { ...SHOP, workloadId: 'b', name: 'Other' }];
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    const bars = wrapper.findAll('tbody tr').map((tr) => tr.findComponent(StateBar).props('idleRead') as string | null);
    expect(bars[0]).toMatch(new RegExp(`^Read \\d+ d ago \\(${exactTime('2026-10-01T12:00:00.000Z').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)\\.$`));
    expect(bars[1]).toBeNull();
    wrapper.unmount();
    rows = [SHOP];
  });

  it('shows in its header the bar of all workloads: their time in each state and their savings, and since when (user request)', async () => {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    const bar = wrapper.find('[data-test="workloads-header"]').findComponent(StateBar);
    expect(bar.props()).toMatchObject({
      states: FLEET.states7d, title: 'All 2 workloads, last 7 days', savings: { saved: FLEET.costs.saved, hourly: 0.12, monthly: 70.08 },
      note: 'Computed 12 min ago; each workload\'s figures are kept 60 minutes.',
    });
    // Its figures' labels in a few plain words (the user, 2026-11-03).
    expect(wrapper.findAll('.dm-strip__figures .dm-figure__label').map((l) => l.text())).toEqual(['saved in 30 days', 'a month']);
    wrapper.unmount();
  });

  it('dates a failed workload from its failure, not from the last write of its run', async () => {
    const failedAt = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const failed = { ...SHOP, state: 'FAILED', failedAt, updatedAt: new Date(Date.now() - 5 * 60_000).toISOString() };
    const { api } = await import('../src/api');
    const original = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path: string) => (path === '/workloads/states' ? FLEET : { workloads: [failed], total: 1, errors: [] }) as never);
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    const bar = wrapper.find('tbody tr').findComponent(StateBar);
    expect((bar.props('facts') as { label: string; value: string }[])[0]).toEqual({ label: 'Failed since', value: `2 h ago (${exactTime(failedAt)})` });
    wrapper.unmount();
    vi.mocked(api).mockImplementation(original);
  });

  // M37 (user request): "remove the 2 "Wakes (..)", "Wake mode", and "Since" columns, move information to the progressbar in
  // the column "Last 7 days"".
  it('says since when, the wake mode and the wakes in the 7-day bar of each row, not in columns of their own; a fact it lacks, left out', async () => {
    const at = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const full = { ...SHOP, updatedAt: at, stats7d: { wakes: 4, ignored: 0, deferred: 0 } };
    // No wake mode, no wakes, no statistics, no date of its state.
    const bare: Record<string, unknown> = { ...SHOP, workloadId: 'b2', name: 'Bare', stats7d: null };
    delete bare.wakeMode;
    delete bare.wakeCount;
    const { api } = await import('../src/api');
    vi.mocked(api).mockImplementation((async (path: string) => { paths.push(path); return path === '/workloads/states' ? FLEET : { workloads: [full, bare], total: 2, errors: [] }; }) as never);
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }, { path: '/routers/:name', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { attachTo: document.body, global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    const headers = wrapper.findAll('thead th').map((th) => th.text());
    for (const gone of ['Since', 'Wake mode', 'Wakes (7 days)', 'Wakes (total)']) expect(headers).not.toContain(gone);
    expect(headers).toContain('Last 7 days');
    const since = `2 h ago (${exactTime(at)})`;
    const [one, two] = wrapper.findAll('tbody tr').map((tr) => tr.find('[data-test="state-bar"]'));
    expect(one!.attributes('aria-label')).toBe(`Last 7 days: awake 17 %, asleep 83 %; Asleep since: ${since}; Wake mode: browser; Wakes in the last 7 days: 4; Wakes in total: 3`);
    expect(two!.attributes('aria-label')).toBe('Last 7 days: awake 17 %, asleep 83 %');
    const lines = async (bar: typeof one) => {
      await bar!.trigger('mouseenter');
      await sleep(300);
      const said = [...document.querySelectorAll('.v-overlay--active [data-test="state-fact"]')].map((l) => l.textContent?.trim());
      await bar!.trigger('mouseleave');
      await sleep(300);
      return said;
    };
    expect(await lines(one)).toEqual([`Asleep since: ${since}`, 'Wake mode: browser', 'Wakes in the last 7 days: 4', 'Wakes in total: 3']);
    expect(await lines(two)).toEqual([]);
    expect(document.body.textContent).not.toMatch(/null|undefined|NaN/);
    // The fleet's bar says none of a row's facts.
    expect(wrapper.find('[data-test="workloads-header"] [data-test="state-bar"]').attributes('aria-label')).toMatch(/^All 2 workloads, last 7 days: awake 17 %, asleep 83 %$/);
    wrapper.unmount();
  });

  // R11: tags, and the filter by tags.
  const mountList = async (role?: 'member') => {
    const pinia = createPinia();
    setActivePinia(pinia);
    if (role) useSession().role = role;
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }, { path: '/routers/:name', component: { render: () => null } }] });
    await router.push('/workloads');
    const wrapper = mount(WorkloadsView, { attachTo: document.body, global: { plugins: [createVuetify({ components }), pinia, router] } });
    await flushPromises();
    return wrapper;
  };

  it('marks a scheduled workload with a calendar icon beside its name (R12)', async () => {
    const { api } = await import('../src/api');
    vi.mocked(api).mockImplementation((async (path: string) => { paths.push(path); return path === '/workloads/states' ? FLEET : { workloads: [{ ...SHOP, scheduled: true }, { ...SHOP, workloadId: 'b1', name: 'Plain' }], total: 2, errors: [] }; }) as never);
    const wrapper = await mountList();
    const rows = wrapper.findAll('tbody tr');
    expect(rows[0]!.find('[data-test="scheduled"]').exists()).toBe(true);
    expect(rows[0]!.find('[data-test="scheduled"]').attributes('aria-label')).toBe('Has a schedule');
    expect(rows[1]!.find('[data-test="scheduled"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shows each workload\'s tags as chips in a Tags column, none for a router before 0.30.0', async () => {
    const { api } = await import('../src/api');
    vi.mocked(api).mockImplementation((async (path: string) => { paths.push(path); return path === '/workloads/states' ? FLEET : { workloads: [{ ...SHOP, tags: { team: 'payments', env: 'staging' } }, { ...SHOP, workloadId: 'b1', name: 'Old' }], total: 2, errors: [] }; }) as never);
    const wrapper = await mountList();
    const headers = wrapper.findAll('thead th').map((th) => th.text());
    const cells = wrapper.findAll('tbody tr').map((r) => r.findAll('td')[headers.indexOf('Tags')]!);
    expect(cells[0]!.findAll('[data-test="tag"]').map((t) => t.text())).toEqual(['env=staging', 'team=payments']);
    expect(cells[1]!.findAll('[data-test="tag"]')).toHaveLength(0);
    wrapper.unmount();
  });

  it('asks for the workloads with all the tags chosen: one tag=key=value each, from the chips or the filter', async () => {
    const { api } = await import('../src/api');
    vi.mocked(api).mockImplementation((async (path: string) => { paths.push(path); return path === '/workloads/states' ? FLEET : { workloads: [{ ...SHOP, tags: { team: 'payments', env: 'staging' } }], total: 1, errors: [] }; }) as never);
    paths.length = 0;
    const wrapper = await mountList();
    // A chip of a row filters by it.
    await wrapper.find('[data-test="tag"]').trigger('click');
    await flushPromises();
    const asked = () => new URLSearchParams(paths.filter((p) => p.startsWith('/workloads?')).at(-1)!.split('?')[1]).getAll('tag');
    expect(asked()).toEqual(['env=staging']);
    // The filter offers the tags seen, and several narrow the list down.
    const filter = wrapper.findComponent({ name: 'VCombobox' });
    expect(filter.props('items')).toEqual(['env=staging', 'team=payments']);
    filter.vm.$emit('update:modelValue', ['env=staging', 'team=payments']);
    await flushPromises();
    expect(asked()).toEqual(['env=staging', 'team=payments']);
    expect(wrapper.text()).not.toContain('No workload yet');
    // Taking the filters off asks for all of them again.
    filter.vm.$emit('update:modelValue', []);
    await flushPromises();
    expect(asked()).toEqual([]);
    wrapper.unmount();
  });

  it('refuses free text in the tag filter with a hint and no request, encodes spaces as %20, and makes the row chips keyboard reachable', async () => {
    const { api } = await import('../src/api');
    vi.mocked(api).mockImplementation((async (path: string) => { paths.push(path); return path === '/workloads/states' ? FLEET : { workloads: [{ ...SHOP, tags: { 'cost center': 'a b' } }], total: 1, errors: [] }; }) as never);
    paths.length = 0;
    const wrapper = await mountList();
    const lists = () => paths.filter((p) => p.startsWith('/workloads?'));
    const before = lists().length;
    const filter = wrapper.findComponent({ name: 'VCombobox' });
    filter.vm.$emit('update:modelValue', ['payments']);
    await flushPromises();
    expect(lists()).toHaveLength(before);
    expect(wrapper.text()).toContain('"payments" is not a tag: write it as key=value');
    expect(filter.props('modelValue')).toEqual([]);
    filter.vm.$emit('update:modelValue', ['=x']);
    await flushPromises();
    expect(lists()).toHaveLength(before);
    // A chip of a row is reachable by keyboard; its filter has the spaces percent-encoded.
    const chip = wrapper.find('[data-test="tag"]');
    expect(chip.attributes('tabindex')).toBe('0');
    await chip.trigger('click');
    await flushPromises();
    expect(lists().at(-1)).toContain('&tag=cost%20center%3Da%20b');
    expect(lists().at(-1)).not.toContain('+center');
    expect(wrapper.text()).not.toContain('is not a tag');
    wrapper.unmount();
  });

  it('shows a member the router column as text, an administrator as links', async () => {
    const { api } = await import('../src/api');
    vi.mocked(api).mockImplementation((async (path: string) => { paths.push(path); return path === '/workloads/states' ? FLEET : { workloads: [SHOP], total: 1, errors: [] }; }) as never);
    const wrapper = await mountList('member');
    const headers = wrapper.findAll('thead th').map((th) => th.text());
    const cell = wrapper.findAll('tbody tr')[0]!.findAll('td')[headers.indexOf('Router')]!;
    expect([cell.text(), cell.find('a').exists()]).toEqual(['dmt-dev', false]);
    wrapper.unmount();
  });
});

// The table (tables design §5): a server table, its pages, size, search and filters asked of the API as before; an export
// reads every page of the list shown, one request at a time.
describe('Workloads view, its table', () => {
  // The API's list: a page of `all` at the offset and limit asked, how many match, and how many pages were asked at once.
  let inFlight = 0;
  let mostInFlight = 0;
  async function serve(all: unknown[]) {
    const { api } = await import('../src/api');
    vi.mocked(api).mockImplementation((async (path: string) => {
      paths.push(path);
      if (path === '/workloads/states') return FLEET;
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      // A page asked while another is still on its way would be counted here.
      await Promise.resolve();
      inFlight -= 1;
      const q = new URLSearchParams(path.split('?')[1]);
      const offset = Number(q.get('offset'));
      return { workloads: all.slice(offset, offset + Number(q.get('limit'))), total: all.length, errors: [], ...(q.get('routers') === '1' ? { routers: [] } : {}) };
    }) as never);
  }
  const numbered = (n: number) => Array.from({ length: n }, (_, i) => ({ ...SHOP, workloadId: `w${String(i).padStart(4, '0')}`, name: `W${String(i).padStart(4, '0')}`, summary: undefined }));
  async function mountAt(address: string) {
    const pinia = createPinia();
    setActivePinia(pinia);
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/workloads', component: WorkloadsView }, { path: '/workloads/:router/:id', component: { render: () => null } }, { path: '/routers/:name', component: { render: () => null } }] });
    await router.push(address);
    const wrapper = mount(WorkloadsView, { attachTo: document.body, global: { plugins: [createVuetify({ components, directives }), pinia, router] } });
    await flushPromises();
    return wrapper;
  }
  const lists = () => paths.filter((p) => p.startsWith('/workloads?'));
  async function exportCsv(wrapper: Awaited<ReturnType<typeof mountAt>>) {
    vi.mocked(download).mockClear();
    await wrapper.find('thead [data-test="dm-table-menu"]').trigger('click');
    await flushPromises();
    (document.querySelector('.v-overlay--active [data-test="dm-table-export-csv"]') as HTMLElement).click();
    for (let i = 0; i < 5 && !vi.mocked(download).mock.calls.length; i += 1) {
      await sleep(20);
      await flushPromises();
    }
    const [name, , body] = vi.mocked(download).mock.calls.at(-1)!;
    expect(name).toMatch(/^dormeto-workloads-\d{4}-\d{2}-\d{2}\.csv$/);
    return (body as string).split('\r\n').slice(0, -1);
  }
  afterEach(() => {
    document.body.innerHTML = '';
    inFlight = 0;
    mostInFlight = 0;
  });

  it('asks the API for its page, its size, the search and the filters as before (scale design §4)', async () => {
    await serve(numbered(60));
    paths.length = 0;
    const wrapper = await mountAt('/workloads?router=dmt-dev&state=ASLEEP');
    expect(lists()).toEqual(['/workloads?limit=25&offset=0&idle=1&states=1&routers=1&router=dmt-dev&state=ASLEEP']);
    expect(wrapper.findAll('tbody tr')).toHaveLength(25);
    // The next page; the routers' health is asked once a minute.
    await wrapper.find('.v-data-table-footer .v-pagination__next button').trigger('click');
    await flushPromises();
    expect(lists().at(-1)).toBe('/workloads?limit=25&offset=25&idle=1&states=1&router=dmt-dev&state=ASLEEP');
    // A search goes back to the first page, once typing pauses.
    await wrapper.find('[data-test="dm-table-search"] input').setValue('shop');
    await sleep(350);
    await flushPromises();
    expect(lists().at(-1)).toBe('/workloads?limit=25&offset=0&idle=1&states=1&q=shop&router=dmt-dev&state=ASLEEP');
    // Another size, from the first page.
    wrapper.findComponent({ name: 'VDataTableFooter' }).findComponent({ name: 'VSelect' }).vm.$emit('update:modelValue', 50);
    await flushPromises();
    expect(lists().at(-1)).toBe('/workloads?limit=50&offset=0&idle=1&states=1&q=shop&router=dmt-dev&state=ASLEEP');
    // A tag, as before.
    wrapper.findComponent({ name: 'VCombobox' }).vm.$emit('update:modelValue', ['env=staging']);
    await flushPromises();
    expect(lists().at(-1)).toBe('/workloads?limit=50&offset=0&idle=1&states=1&q=shop&router=dmt-dev&state=ASLEEP&tag=env%3Dstaging');
    // Its filters in the toolbar, left of the search.
    const toolbar = wrapper.find('.dm-table__toolbar');
    expect(toolbar.find('[data-test="tag-filter"]').exists()).toBe(true);
    expect(toolbar.text()).toContain('dmt-dev · asleep');
    wrapper.unmount();
  });

  it('exports every workload of the search and filters, reading the API\'s pages one at a time, the filters in the PDF', async () => {
    await serve(numbered(250));
    const wrapper = await mountAt('/workloads?attention=1');
    await wrapper.find('[data-test="dm-table-search"] input').setValue('w0');
    await sleep(350);
    await flushPromises();
    paths.length = 0;
    mostInFlight = 0;
    const lines = await exportCsv(wrapper);
    expect(lists()).toEqual([0, 100, 200].map((offset) => `/workloads?limit=100&offset=${offset}&idle=1&states=1&q=w0&attention=1`));
    expect(mostInFlight).toBe(1);
    expect(lines).toHaveLength(1 + 250);
    expect([lines[1]!.split(',')[1], lines[250]!.split(',')[1]]).toEqual(['W0000 (w0000)', 'W0249 (w0249)']);
    expect((wrapper.findComponent(DmTable).props() as { exported: unknown }).exported).toEqual({ name: 'workloads', title: 'Workloads', filters: ['Needing attention'] });
    wrapper.unmount();
  });

  // GET /workloads always counts the workloads matching (total), so the table pages on it and an export ends there.
  it('ends its export at the total the API counts, without asking a page beyond, or at a short page', async () => {
    await serve(numbered(200));
    let wrapper = await mountAt('/workloads');
    paths.length = 0;
    let lines = await exportCsv(wrapper);
    expect(lists()).toEqual([0, 100].map((offset) => `/workloads?limit=100&offset=${offset}&idle=1&states=1`));
    expect(lines).toHaveLength(1 + 200);
    wrapper.unmount();
    await serve(numbered(250));
    wrapper = await mountAt('/workloads');
    paths.length = 0;
    lines = await exportCsv(wrapper);
    expect(lists()).toEqual([0, 100, 200].map((offset) => `/workloads?limit=100&offset=${offset}&idle=1&states=1`));
    expect(lines).toHaveLength(1 + 250);
    wrapper.unmount();
  });

  it('fits its columns on a PDF page at their narrowest', async () => {
    await serve([SHOP]);
    const wrapper = await mountAt('/workloads');
    const { headers } = wrapper.findComponent(DmTable).props() as { headers: { export?: boolean }[] };
    expect(headers.filter((h) => h.export !== false).length).toBeLessThanOrEqual(PDF_COLUMNS_MAX);
    wrapper.unmount();
  });

  it('cuts an export at 5,000 workloads, saying how many match', async () => {
    await serve(numbered(7_200));
    const wrapper = await mountAt('/workloads');
    paths.length = 0;
    const lines = await exportCsv(wrapper);
    expect(lists()).toHaveLength(50);
    expect(lists().at(-1)).toBe('/workloads?limit=100&offset=4900&idle=1&states=1');
    expect(lines).toHaveLength(1 + 5_000 + 1);
    expect(lines.at(-1)).toBe('"The first 5,000 rows of 7,200: narrow the search or the filters to export the others.",,,,,,,,');
    wrapper.unmount();
  });

  it('exports each column in words: the account and its cloud, the workload, its backends, router, tags, state and pause, its week with since when, its wake mode and wakes (M37), URL and savings', async () => {
    const paused = { scope: 'workload', by: 'ops@example.com', at: '2026-10-07T06:00:00.000Z', reason: 'load test' };
    const full = { ...SHOP, url: 'https://shop.example.com/', tags: { team: 'payments', env: 'staging' }, stats7d: { wakes: 4, ignored: 0, deferred: 0 }, pauses: [paused], scheduled: true,
      updatedAt: '2026-10-09T10:00:00.000Z', costs: { ...SHOP.costs, saved: { usd: 41.5, hours: 120, unpricedHours: 0 } } };
    await serve([full, DEMO_VM]);
    const wrapper = await mountAt('/workloads');
    expect(await exportCsv(wrapper)).toEqual([
      // Money as a number, its currency in the column's title.
      'Account or project,Workload,Backend,Router,Tags,State,Last 7 days,URL,"Saved (30 days, $)"',
      '111122223333 (AWS),Shop (a4dffc5bf369a297) · Storefront of the shop team · has a schedule,"Auto Scaling group, RDS instance",dmt-dev,"env=staging, team=payments",'
        + 'Asleep · Paused by ops@example.com at 2026-10-07T06:00:00.000Z: load test,'
        + '"awake 17 %, asleep 83 % · idle 89 % · Asleep since: 2026-10-09T10:00:00.000Z · Wake mode: browser · Wakes in the last 7 days: 4 · Wakes in total: 3",https://shop.example.com/,41.50',
      // A fact it lacks (no date of its state, no statistics) is left out.
      'dormeto-dev (Google Cloud),Demo VM (b5eed0c6a470b3a8),"Compute Engine VM, Cloud SQL instance",dmtr-dormeto-dev-europe-west2,,Asleep,"awake 17 %, asleep 83 % · idle 89 % · Wake mode: browser · Wakes in total: 3",,0.00',
    ]);
    expectEveryColumnSaid(wrapper, 'workloads', full);
    // No action on a row: no "⋮" but the table's.
    expect(wrapper.findAll('[data-test="dm-row-menu"]')).toHaveLength(0);
    expect(wrapper.find('thead [data-test="dm-table-menu"]').attributes('aria-label')).toBe('Table actions: Workloads');
    wrapper.unmount();
  });
});

