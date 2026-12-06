// A workload's time in each state over 7 days (user request): the bar of its Workloads row and of its view's header, in the
// history's colors, each state and its share explained in its tooltip.
import { describe, expect, it } from 'vitest';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import * as directives from 'vuetify/directives';
import StateBar from '../src/components/StateBar.vue';

globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Object.defineProperty(window, 'visualViewport', {
  configurable: true,
  value: { width: 1280, height: 800, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
});

// A day without history, then 6 days: asleep 5 days, awake 23 h 53 min 20 s, waking 6 min 40 s.
const STATES = { from: '2026-10-02T12:00:00.000Z', to: '2026-10-09T12:00:00.000Z', totals: { UNKNOWN: 86_400, ASLEEP: 432_000, AWAKE: 86_000, WAKING: 400 } };
const render = (props: Record<string, unknown>) => mount(StateBar, { props, attachTo: document.body, global: { plugins: [createVuetify({ components, directives })] } });
const hover = async (wrapper: ReturnType<typeof render>) => {
  await wrapper.find('[data-test="state-bar"]').trigger('mouseenter');
  await nextTick();
  await new Promise((r) => setTimeout(r, 300));
  return document.body.textContent ?? '';
};
const widths = (wrapper: ReturnType<typeof render>) => wrapper.findAll('[data-test="state-segment"]').map((s) => Number.parseFloat(s.attributes('style')!.match(/width: ([\d.]+)%/)![1]!));

describe('StateBar', () => {
  it('draws the time with history in each state, in the history\'s colors, awake first and asleep last; a short one stays visible', () => {
    const wrapper = render({ states: STATES });
    const segments = wrapper.findAll('[data-test="state-segment"]');
    expect(segments.map((s) => s.classes().find((c) => c.startsWith('bg-')))).toEqual(['bg-success', 'bg-warning', 'bg-info']);
    const [awake, waking, asleep] = widths(wrapper);
    expect(awake! + asleep! + waking!).toBeCloseTo(100, 5);
    expect(asleep! / awake!).toBeCloseTo(432_000 / 86_000, 0);
    expect(waking).toBeGreaterThanOrEqual(1);
    expect(wrapper.find('[data-test="state-bar"]').attributes('aria-label')).toBe('Last 7 days: awake 17 %, waking <1 %, asleep 83 %');
    wrapper.unmount();
  });

  it('explains each state with its share and time in its tooltip, the time without history, and the hours without requests', async () => {
    const wrapper = render({ states: STATES, idleHours7d: 150, requests7d: 12 });
    const text = await hover(wrapper);
    expect(text).toContain('Last 7 days, of the time with history');
    expect(text).toMatch(/Awake17 %23 h 53 min.*serving requests/);
    expect(text).toMatch(/Asleep83 %5 d.*backends stopped/);
    expect(text).toMatch(/Waking<1 %6 min 40 s/);
    expect(text).toContain('No history for 1 d of the 7 days');
    expect(text).toContain('Requests: 150 of 168 hours without any request to its target group (12 requests in 7 days).');
    wrapper.unmount();
  });

  it('says when the hours without requests were read, after them, when it is told', async () => {
    const wrapper = render({ states: STATES, idleHours7d: 150, requests7d: 12, idleRead: 'Read 3 d ago (Oct 1, 2026, 12:00:00 PM UTC).' });
    expect(await hover(wrapper)).toContain('Requests: 150 of 168 hours without any request to its target group (12 requests in 7 days). Read 3 d ago (Oct 1, 2026, 12:00:00 PM UTC).');
    wrapper.unmount();
    // No idle hours, no date.
    const none = render({ states: STATES, idleRead: 'Read 3 d ago (Oct 1, 2026, 12:00:00 PM UTC).' });
    expect(await hover(none)).not.toContain('Read 3 d ago');
    none.unmount();
  });

  it('says what the requests went to in the workload\'s cloud: an AWS one\'s target group, a Google Cloud one\'s backend service', async () => {
    const said = [];
    for (const cloud of ['aws', 'gcp']) {
      const wrapper = render({ states: STATES, idleHours7d: 150, requests7d: 12, cloud });
      said.push((await hover(wrapper)).match(/Requests: [^.]*\./)?.[0]);
      wrapper.unmount();
    }
    expect(said).toEqual([
      'Requests: 150 of 168 hours without any request to its target group (12 requests in 7 days).',
      'Requests: 150 of 168 hours without any request to its backend service (12 requests in 7 days).',
    ]);
  });

  it('says the base cost of what the naps stop, what they saved in the last 30 days, and a month\'s saving at that rate (user request)', async () => {
    const savings = { saved: { usd: 3.2, hours: 600, unpricedHours: 20 }, monthly: 11.169, hourly: 0.017 };
    const wrapper = render({ states: STATES, savings });
    const text = await hover(wrapper);
    expect(text).toContain('Base cost of what the naps stop: $0.017 an hour · $12.4 a month');
    expect(text).toContain('Saved in the last 30 days: about $3.2, part not priced');
    expect(text).toContain('Estimated saving: about $11.2 a month at that rate');
    wrapper.unmount();
    const unpriced = render({ states: STATES, savings: { saved: { usd: 0, hours: 720, unpricedHours: 720 }, monthly: null, hourly: null } });
    const other = await hover(unpriced);
    expect(other).toContain('Saved in the last 30 days: not priced yet');
    expect(other).not.toContain('Estimated saving');
    expect(other).not.toContain('Base cost');
    unpriced.unmount();
  });

  it('says Spot is priced at Spot prices, and the discounts when set (R9.5)', async () => {
    const savings = { saved: { usd: 3.2, hours: 600, unpricedHours: 0 }, hourly: 0.02, monthly: 13 };
    const plain = render({ states: STATES, savings: { ...savings, discounts: null } });
    const text = await hover(plain);
    expect(text).toContain('Spot at Spot prices');
    expect(text).not.toContain('after discounts');
    plain.unmount();
    const discounted = render({ states: STATES, savings: { ...savings, discounts: { compute: 20, databases: 30 } } });
    expect(await hover(discounted)).toContain('after discounts (compute 20%, databases 30%)');
    discounted.unmount();
  });

  it('says Google Cloud list prices and Spot VMs for a Google Cloud workload, never AWS\'s', async () => {
    const wrapper = render({ states: STATES, cloud: 'gcp', savings: { saved: { usd: 3.2, hours: 600, unpricedHours: 0 }, hourly: 0.02, monthly: 13, discounts: null } });
    const text = await hover(wrapper);
    expect(text).toContain('Estimates: Google Cloud list prices of what the naps stopped, Spot VMs at Spot prices');
    expect(text).not.toContain('AWS');
    wrapper.unmount();
  });

  it('gives a Google Cloud workload\'s three notes: Windows licenses, a suspended VM\'s memory, the Cloud SQL tiers priced', async () => {
    const wrapper = render({ states: STATES, cloud: 'gcp', savings: { saved: { usd: 3.2, hours: 600, unpricedHours: 0 }, hourly: 0.02, monthly: 13, discounts: null } });
    const text = await hover(wrapper);
    expect(text).toContain('Windows licenses are not counted');
    expect(text).toContain('a suspended VM\'s memory, which Google still bills, is subtracted');
    expect(text).toContain('Cloud SQL (MySQL and PostgreSQL) is priced for custom, shared-core and Enterprise Plus N tiers (others not priced)');
    wrapper.unmount();
    const aws = render({ states: STATES, savings: { saved: { usd: 3.2, hours: 600, unpricedHours: 0 }, hourly: 0.02, monthly: 13, discounts: null } });
    expect(await hover(aws)).not.toContain('Windows licenses');
    aws.unmount();
  });

  it('takes a title and a note: the bar of all workloads (user request)', async () => {
    const wrapper = render({ states: STATES, title: 'All 12 workloads, last 7 days', note: 'Computed 12 min ago; each workload\'s figures are kept 60 minutes.' });
    expect(wrapper.find('[data-test="state-bar"]').attributes('aria-label')).toMatch(/^All 12 workloads, last 7 days: awake/);
    const text = await hover(wrapper);
    expect(text).toContain('All 12 workloads, last 7 days, of the time with history');
    expect(text).toContain('Computed 12 min ago; each workload\'s figures are kept 60 minutes.');
    wrapper.unmount();
  });

  it('keeps each state on one line in a tooltip wide enough for its meaning (user request)', async () => {
    const wrapper = render({ states: STATES, idleHours7d: 150, requests7d: 12 });
    await hover(wrapper);
    expect(wrapper.findComponent({ name: 'VTooltip' }).props('maxWidth')).toBe('600');
    const content = document.querySelector<HTMLElement>('.v-tooltip .v-overlay__content')!;
    const cells = [...content.querySelectorAll('.rows tr')].map((tr) => [...tr.querySelectorAll('td')].slice(0, 3).every((td) => td.classList.contains('text-no-wrap')));
    expect(cells).toEqual([true, true, true]);
    wrapper.unmount();
  });

  // M37 (user request): what a Workloads row's Since, Wake mode and Wakes columns said, given by the view.
  it('says the facts it is given, one labelled line each after the states, and in its accessible name; none given, none said', async () => {
    const facts = [{ label: 'Asleep since', value: '2 h ago (Oct 9, 2026, 10:00:00 AM UTC)' }, { label: 'Wake mode', value: 'browser' }];
    const lines = () => [...document.querySelectorAll('.v-tooltip [data-test="state-fact"]')].map((l) => l.textContent?.trim());
    const wrapper = render({ states: STATES, facts });
    expect(wrapper.find('[data-test="state-bar"]').attributes('aria-label'))
      .toBe('Last 7 days: awake 17 %, waking <1 %, asleep 83 %; Asleep since: 2 h ago (Oct 9, 2026, 10:00:00 AM UTC); Wake mode: browser');
    expect(await hover(wrapper)).toMatch(/asleep83 %.*Asleep since: 2 h ago/i);
    expect(lines()).toEqual(['Asleep since: 2 h ago (Oct 9, 2026, 10:00:00 AM UTC)', 'Wake mode: browser']);
    wrapper.unmount();
    // Without history yet, the facts are still said.
    const fresh = render({ states: null, facts });
    expect(await hover(fresh)).toContain('No history yet');
    expect(lines()).toEqual(['Asleep since: 2 h ago (Oct 9, 2026, 10:00:00 AM UTC)', 'Wake mode: browser']);
    expect(fresh.find('[data-test="state-bar"]').attributes('aria-label')).toBe('Last 7 days: no history yet; Asleep since: 2 h ago (Oct 9, 2026, 10:00:00 AM UTC); Wake mode: browser');
    fresh.unmount();
    const plain = render({ states: STATES });
    await hover(plain);
    expect(lines()).toEqual([]);
    expect(plain.find('[data-test="state-bar"]').attributes('aria-label')).toBe('Last 7 days: awake 17 %, waking <1 %, asleep 83 %');
    plain.unmount();
  });

  it('says when there is no history yet, and draws nothing', async () => {
    for (const states of [null, { ...STATES, totals: { UNKNOWN: 604_800 } }]) {
      const wrapper = render({ states });
      expect(wrapper.findAll('[data-test="state-segment"]')).toHaveLength(0);
      expect(await hover(wrapper)).toContain('No history yet');
      wrapper.unmount();
    }
  });
});
