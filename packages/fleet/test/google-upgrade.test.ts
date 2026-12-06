// A Google Cloud router's upgrade from the manager (router upgrade design 2026-12-06 §6): the pin the release writes
// beside the router's version, and the verdict the API, the dashboard and the CLI read.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GOOGLE_UPGRADE_MINIMUM, googleUpgrade, readGooglePin, type GooglePin, googleUpgradeUnfinished } from '../src/clouds.js';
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

  // Before and after a release: the release writes the file in the commit that pins the router in package.json.
  it('is committed with no version, or with the router version the manager pins', () => {
    const pinned = (JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { dormeto: { router: string } }).dormeto.router;
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect([null, pinned]).toContain(googlePin.version);
  });

  it('reads the file as the release tool writes it: two-space JSON with a trailing newline, the access digest 64 hex', () => {
    const text = readFileSync(new URL('./fixtures/google-router-released.json', import.meta.url), 'utf8');
    const pin = readGooglePin(JSON.parse(text));
    expect(pin).toEqual({ version: '0.45.0', digests: { europe: sha('a'), us: sha('b'), asia: sha('c') }, access: 'd'.repeat(64) });
    // The form the tool writes (vision tools/release/lib.mjs googlePin): what is read, written again, is the file.
    expect(`${JSON.stringify(pin, null, 2)}\n`).toBe(text);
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

  it('is possible again for a router at the pin\'s version whose last upgrade to it failed while its install record names another version: the router finishes it when asked again', () => {
    const lost = { state: 'failed', version: '0.45.0', from: '0.44.0', step: 'health', error: 'the upgrade did not end: ask again' };
    const at = { ...ROUTER, version: '0.45.0' };
    const unfinished = { ...ANSWER, recorded: '0.44.0', last: lost };
    expect(googleUpgrade(unfinished, at, PIN, '0.45.0')).toEqual({ possible: true, to: '0.45.0' });
    // Only for the pin's version, only while it reads failed, only at that version; and the router's other refusals hold.
    for (const last of [{ ...lost, version: '0.44.1' }, { ...lost, state: 'done' }, { ...lost, state: 'running' }, { state: 'none' }, null, 'failed']) {
      expect(googleUpgrade({ ...unfinished, last }, at, PIN, '0.45.0')).toEqual({ possible: false, reason: 'up-to-date' });
    }
    expect(googleUpgrade(unfinished, { ...ROUTER, version: '0.45.1' }, PIN, '0.45.0')).toEqual({ possible: false, reason: 'up-to-date' });
    expect(googleUpgrade({ ...unfinished, allowed: false }, at, PIN, '0.45.0')).toMatchObject({ possible: false, reason: 'upgrade-not-granted' });
    expect(googleUpgrade({ ...unfinished, access: 'acc-0' }, at, PIN, '0.45.0')).toMatchObject({ possible: false, reason: 'access-change' });
  });

  it('is up to date when the install record names the pin\'s version, or the answer does not say which it names: the router would refuse not-newer', () => {
    const lost = { state: 'failed', version: '0.45.0', from: '0.44.0', step: 'health', error: 'the upgrade did not end: ask again' };
    const at = { ...ROUTER, version: '0.45.0' };
    // A failed upgrade, then the CLI's install of the same version: the record is at the release, nothing is left to finish.
    expect(googleUpgrade({ ...ANSWER, recorded: '0.45.0', last: lost }, at, PIN, '0.45.0')).toEqual({ possible: false, reason: 'up-to-date' });
    // A record later than the release (the CLI installed a newer router): nothing of that upgrade is left to finish.
    expect(googleUpgradeUnfinished({ ...ANSWER, recorded: '0.45.1', last: lost }, '0.45.0')).toBe(false);
    expect(googleUpgradeUnfinished({ ...ANSWER, recorded: 'later', last: lost }, '0.45.0')).toBe(false);
    expect(googleUpgradeUnfinished({ ...ANSWER, recorded: '0.44.0', last: lost }, '0.45.0')).toBe(true);
    // No recorded (no install record, or none with a version), or one that is no version's text.
    for (const recorded of [undefined, null, '', 45]) {
      expect(googleUpgrade({ ...ANSWER, ...(recorded === undefined ? {} : { recorded: recorded as string }), last: lost }, at, PIN, '0.45.0')).toEqual({ possible: false, reason: 'up-to-date' });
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
