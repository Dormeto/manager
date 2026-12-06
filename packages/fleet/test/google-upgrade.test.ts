// A Google Cloud router's upgrade from the manager (router upgrade design 2026-12-06 §6): the pin the release writes
// beside the router's version, and the verdict the API, the dashboard and the CLI read.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GOOGLE_UPGRADE_MINIMUM, googleUpgrade, readGooglePin, type GooglePin } from '../src/clouds.js';
import { googlePin } from '../src/google-pin.js';
import * as fleet from '../src/index.js';

const sha = (c: string) => `sha256:${c.repeat(64)}`;
const PIN: GooglePin = { version: '0.45.0', digests: { europe: sha('a'), us: sha('b'), asia: sha('c') }, access: 'acc-1' };
const ROUTER = { project: 'dormeto-dev', region: 'europe-west1', version: '0.44.0' };
const ANSWER = { allowed: true, image: 'dormeto' as const, access: 'acc-1', last: { state: 'none' } };
const INSTALL = 'dormeto gcp routers install --project dormeto-dev --region europe-west1 --version 0.45.0';

describe('the Google Cloud router pin', () => {
  it('is the file the release writes, read as it is: a version with its three digests and access digest, or no version', () => {
    const file = JSON.parse(readFileSync(new URL('../src/google-router.json', import.meta.url), 'utf8')) as unknown;
    expect(googlePin).toEqual(readGooglePin(file));
    expect(googlePin.version === null || /^\d+\.\d+\.\d+$/.test(googlePin.version)).toBe(true);
    expect(fleet.googlePin).toBe(googlePin);
    expect(fleet.googleUpgrade).toBe(googleUpgrade);
  });

  it('reads a release\'s pin whole, and anything else as no version', () => {
    expect(readGooglePin(PIN)).toEqual(PIN);
    expect(readGooglePin({ ...PIN, extra: 1 })).toEqual(PIN);
    expect(readGooglePin({ version: null })).toEqual({ version: null });
    for (const bad of [null, 'x', {}, { version: '0.45.0' }, { ...PIN, version: '0.45' }, { ...PIN, version: '0.45.0-dev.1' }, { ...PIN, access: '' }, { ...PIN, access: 3 },
      { ...PIN, digests: { europe: sha('a'), us: sha('b') } }, { ...PIN, digests: { ...PIN.digests, asia: 'sha256:abc' } }, { ...PIN, digests: { ...PIN.digests, us: sha('B') } }]) {
      expect(readGooglePin(bad)).toEqual({ version: null });
    }
  });
});

describe('googleUpgrade', () => {
  it('is possible to the pin\'s version when the router allows it, runs Dormeto\'s image and has the release\'s access', () => {
    expect(googleUpgrade(ANSWER, ROUTER, PIN, '0.45.0')).toEqual({ possible: true, to: '0.45.0' });
    // An upgrade that runs or failed changes nothing: the router follows or takes the next one.
    expect(googleUpgrade({ ...ANSWER, last: { state: 'failed', error: 'x' } }, ROUTER, PIN, '0.45.0')).toEqual({ possible: true, to: '0.45.0' });
    // A dev router of the release comes before it, as the router compares them.
    expect(googleUpgrade(ANSWER, { ...ROUTER, version: '0.45.0-dev.2' }, PIN, '0.45.0')).toEqual({ possible: true, to: '0.45.0' });
    // A version the manager does not know is the router's to refuse.
    expect(googleUpgrade(ANSWER, { ...ROUTER, version: '' }, PIN, '0.45.0')).toEqual({ possible: true, to: '0.45.0' });
  });

  it('says no-release while the pin is not the manager\'s router version, whatever the router says', () => {
    const text = `A Google Cloud router is upgraded with the CLI: ${INSTALL}`;
    expect(googleUpgrade(ANSWER, ROUTER, { version: null }, '0.45.0')).toEqual({ possible: false, reason: 'no-release', text });
    // A pin for another version (a dev manager that pins another router, a pin left behind).
    expect(googleUpgrade(ANSWER, ROUTER, { ...PIN, version: '0.44.0' }, '0.45.0')).toEqual({ possible: false, reason: 'no-release', text });
    expect(googleUpgrade(ANSWER, { ...ROUTER, version: '0.45.0' }, { version: null }, '0.45.0')).toMatchObject({ reason: 'no-release' });
    expect(googleUpgrade(undefined, ROUTER, PIN, undefined)).toEqual({ possible: false, reason: 'no-release', text: 'A Google Cloud router is upgraded with the CLI: dormeto gcp routers install --project dormeto-dev --region europe-west1' });
  });

  it('says up-to-date, with no text, for a router at the pin\'s version or later, before anything the router says', () => {
    for (const version of ['0.45.0', '0.45.1', '0.46.0-dev.1', '1.0.0']) {
      expect(googleUpgrade(undefined, { ...ROUTER, version }, PIN, '0.45.0')).toEqual({ possible: false, reason: 'up-to-date' });
      expect(googleUpgrade({ allowed: false, image: 'own', access: 'other' }, { ...ROUTER, version }, PIN, '0.45.0')).toEqual({ possible: false, reason: 'up-to-date' });
    }
  });

  it('says too-old for a router whose answer has no upgrade, before the other reasons', () => {
    expect(GOOGLE_UPGRADE_MINIMUM).toBe('0.45.0');
    for (const answer of [undefined, null]) {
      expect(googleUpgrade(answer, ROUTER, PIN, '0.45.0')).toEqual({ possible: false, reason: 'too-old', text: `Routers before 0.45.0 are upgraded with the CLI: ${INSTALL}` });
    }
  });

  it('says own-image, then upgrade-not-granted, then access-change, each with the command for the project, the region and the version', () => {
    const none = { allowed: false, image: 'own' as const, access: 'other' };
    expect(googleUpgrade(none, ROUTER, PIN, '0.45.0')).toEqual({
      possible: false, reason: 'own-image',
      text: 'This router runs your own image: push router 0.45.0 to your registry and run dormeto gcp routers install --project dormeto-dev --region europe-west1 --image <your image>',
    });
    expect(googleUpgrade({ ...none, image: 'dormeto' }, ROUTER, PIN, '0.45.0')).toEqual({
      possible: false, reason: 'upgrade-not-granted', text: `This router's project has not allowed upgrades from the manager: ${INSTALL} --with upgrades`,
    });
    // No install record yet (image null): nothing allows the upgrade.
    expect(googleUpgrade({ allowed: false, image: null, access: 'acc-1' }, ROUTER, PIN, '0.45.0')).toMatchObject({ reason: 'upgrade-not-granted' });
    expect(googleUpgrade({ ...none, image: 'dormeto', allowed: true }, ROUTER, PIN, '0.45.0')).toEqual({
      possible: false, reason: 'access-change', text: `Router 0.45.0 needs access this router does not have, and a CLI that installs router 0.45.0: ${INSTALL}`,
    });
    // An answer without an access digest is not the release's.
    expect(googleUpgrade({ allowed: true, image: 'dormeto' }, ROUTER, PIN, '0.45.0')).toMatchObject({ reason: 'access-change' });
    // Allowed without an image the router calls Dormeto's: not offered.
    expect(googleUpgrade({ allowed: true, image: null, access: 'acc-1' }, ROUTER, PIN, '0.45.0')).toMatchObject({ possible: false, reason: 'upgrade-not-granted' });
  });

  it('names another project, region and version in every sentence', () => {
    const pin = { ...PIN, version: '1.2.3' };
    const router = { project: 'other-project', region: 'us-central1', version: '1.2.2' };
    for (const answer of [undefined, { allowed: false, image: 'own' as const }, { allowed: false, image: 'dormeto' as const }, { allowed: true, image: 'dormeto' as const, access: 'x' }]) {
      const verdict = googleUpgrade(answer, router, pin, '1.2.3');
      expect(verdict.possible).toBe(false);
      const text = (verdict as { text?: string }).text ?? '';
      expect(text).toContain('dormeto gcp routers install --project other-project --region us-central1');
      if (answer) expect(text).toContain('1.2.3');
    }
  });
});
