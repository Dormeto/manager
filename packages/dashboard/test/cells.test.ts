// Cells of the discovery table: a short visible value, the details in a tooltip (hover or keyboard focus).
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createVuetify } from 'vuetify';
import * as components from 'vuetify/components';
import BackendLabel from '../src/components/BackendLabel.vue';
import IdleBar from '../src/components/IdleBar.vue';
import BackendKinds from '../src/components/BackendKinds.vue';
import RegionLabel from '../src/components/RegionLabel.vue';
import StatusChip from '../src/components/DiscoveryStatusChip.vue';
import { exactTime } from '../src/format';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// jsdom has no ResizeObserver nor visualViewport, which the Vuetify overlays use to position their content.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
Object.defineProperty(window, 'visualViewport', {
  configurable: true,
  value: { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, pageLeft: 0, pageTop: 0, scale: 1, addEventListener() {}, removeEventListener() {} },
});

let wrapper: VueWrapper | undefined;
afterEach(() => wrapper?.unmount());
const render = (component: object, props: Record<string, unknown>) => {
  wrapper = mount(component, { props, attachTo: document.body, global: { plugins: [createVuetify({ components })] } });
  return wrapper;
};
// The tooltip's text once its activator is hovered.
async function tooltipOf(w: VueWrapper, selector: string) {
  await w.find(selector).trigger('mouseenter');
  await nextTick();
  await sleep(300);
  return document.querySelector('.v-overlay-container')?.textContent ?? '';
}

describe('discovery cells', () => {
  it('shows a region as its flag only, its location, country and code in the tooltip', async () => {
    const w = render(RegionLabel, { region: 'eu-west-1' });
    expect(w.text()).toBe('');
    expect(w.find('img').attributes('src')).toMatch(/\.svg|^data:image\/svg/);
    expect(w.find('.region-label').attributes('aria-label')).toBe('eu-west-1, Europe (Ireland)');
    const tip = await tooltipOf(w, '.region-label');
    expect(tip).toContain('Europe (Ireland)');
    expect(tip).toContain('Ireland · eu-west-1');
  });

  it('says a Google Cloud region\'s location is Google Cloud\'s, and an AWS region\'s is AWS\'s', async () => {
    const gcp = render(RegionLabel, { region: 'europe-west2' });
    expect(gcp.find('.region-label').attributes('aria-label')).toBe('europe-west2, London');
    const tip = await tooltipOf(gcp, '.region-label');
    expect(tip).toContain('Google Cloud location');
    expect(tip).toContain('London');
    expect(tip).toContain('United Kingdom · europe-west2');
    expect(tip).not.toContain('AWS location');
    wrapper?.unmount();
    expect(await tooltipOf(render(RegionLabel, { region: 'eu-west-1' }), '.region-label')).toContain('AWS location');
  });

  it('names a plain Google Cloud kind to screen readers (its icon is not aria-hidden)', () => {
    const w = render(BackendKinds, { kinds: ['instance'], cloud: 'gcp', plain: true });
    const icon = w.find('[aria-label="Compute Engine VM"]');
    expect(icon.exists()).toBe(true);
    expect(icon.attributes('aria-hidden')).not.toBe('true');
  });

  it('shows `global` (a Google Cloud global load balancer) as the earth alone, named global, what it means in the tooltip', async () => {
    const w = render(RegionLabel, { region: 'global' });
    expect(w.text()).toBe('');
    expect(w.find('img').exists()).toBe(false);
    expect(w.find('.region-label .v-icon').exists()).toBe(true);
    expect(w.find('.region-label').attributes('aria-label')).toBe('global');
    expect(w.find('.region-label').attributes('tabindex')).toBe('0');
    const tip = await tooltipOf(w, '.region-label');
    expect(tip).toContain('A global load balancer');
    expect(tip).toContain('It serves every region, so its candidates have none.');
  });

  it('shows an unknown region as a globe, its code in the tooltip', async () => {
    const w = render(RegionLabel, { region: 'xx-moon-1' });
    expect(w.find('img').exists()).toBe(false);
    expect(await tooltipOf(w, '.region-label')).toContain('xx-moon-1');
  });

  it('shows a backend as its icon and id, its service and ARN in the tooltip', async () => {
    const w = render(BackendLabel, { backend: { kind: 'instance', id: 'i-0f30c85bc47412bf3' }, account: '121014831971', region: 'eu-west-1' });
    expect(w.text()).toBe('i-0f30c85bc47412bf3');
    expect(w.text()).not.toContain('EC2 instance');
    expect(w.find('.backend-label .mono').classes()).toContain('nowrap'); // never "i-" alone on a line
    const tip = await tooltipOf(w, '.backend-label');
    expect(tip).toContain('EC2 instance');
    expect(tip).toContain('arn:aws:ec2:eu-west-1:121014831971:instance/i-0f30c85bc47412bf3');
  });

  it('shows the idle share as a colored bar without text, explained in the tooltip', async () => {
    const w = render(IdleBar, { idleHours7d: 154, requests7d: 1234 });
    expect(w.text()).toBe('');
    expect(w.html()).toContain('background-color: rgb(57, 182, 32)'); // hsl(110 70% 42%), as jsdom serializes it
    expect(w.find('.idle-bar').attributes('aria-label')).toBe('Idle 92 % of the last 7 days');
    const tip = await tooltipOf(w, '.idle-bar');
    expect(tip).toContain('154 of 168 hours without any request');
    expect(tip).toContain('CloudWatch');
  });

  it('dates the idle share in its tooltip when the API says when it was read, and says a share the last run did not read', async () => {
    const now = Date.parse('2026-10-04T12:00:00.000Z');
    const fresh = await tooltipOf(render(IdleBar, { idleHours7d: 154, requests7d: 1234, readAt: '2026-10-04T09:00:00.000Z', now }), '.idle-bar');
    expect(fresh).toContain(`Read 3 h ago (${exactTime('2026-10-04T09:00:00.000Z')}).`);
    wrapper!.unmount();
    const stale = await tooltipOf(render(IdleBar, { idleHours7d: 154, requests7d: 1234, readAt: '2026-10-01T12:00:00.000Z', now, stale: true }), '.idle-bar');
    expect(stale).toContain(`Read 3 d ago (${exactTime('2026-10-01T12:00:00.000Z')}): the last discovery run did not read it.`);
    wrapper!.unmount();
    // An earlier API, or a share whose time is not known: no date.
    expect(await tooltipOf(render(IdleBar, { idleHours7d: 154, requests7d: 1234 }), '.idle-bar')).not.toContain('Read ');
  });

  it('says in the tooltip that a Google Cloud idle share is estimated from Cloud Monitoring\'s sampled metrics', async () => {
    const w = render(IdleBar, { idleHours7d: 154, requests7d: 1234, cloud: 'gcp' });
    const tip = await tooltipOf(w, '.idle-bar');
    expect(tip).toContain('154 of 168 hours without any request to its backend service');
    expect(tip).toContain('Cloud Monitoring');
    expect(tip).toContain('estimate');
    expect(tip).not.toContain('CloudWatch');
  });

  it('shows a status as its icon alone, its short name the icon\'s and the tooltip\'s first line, its meaning and transitions under it', async () => {
    const w = render(StatusChip, { status: 'pending-onboarding' });
    expect(w.text()).toBe('');
    const mark = w.find('[data-test="status-mark"]');
    expect([mark.attributes('aria-label'), mark.attributes('tabindex'), mark.attributes('role')]).toEqual(['To onboard', '0', 'img']);
    expect(mark.classes()).toContain('text-primary');
    const tip = await tooltipOf(w, '[data-test="status-mark"]');
    // The name once, then what it means.
    expect(tip.match(/To onboard/g)).toHaveLength(1);
    expect(tip).toContain('Eligible and in the perimeter');
    expect(tip).toContain('Onboard → Managed');
    expect(tip).toContain('Dismiss → Dismissed');
  });

  it('gives each discovery status its own icon', async () => {
    const { STATUSES, statusIcon } = await import('../src/discovery');
    const icons = STATUSES.map(statusIcon);
    expect(new Set(icons).size).toBe(STATUSES.length);
    for (const icon of icons) expect(icon).toMatch(/^M/);
  });
});
