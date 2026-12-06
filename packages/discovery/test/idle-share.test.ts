// An idle share its cloud's metrics did not give (the cloud duplication design's B9): the run's text for HTTP candidates, one
// for both clouds, the share a scan keeps, and the time a share was read.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { idleReadAtOf, idleUnread, keptShare, unreadShare } from '../src/idle-share.js';

describe('an idle share the cloud\'s metrics did not give', () => {
  it('is said in one text for both clouds, with the cloud\'s error, in the standalone candidates\' words', () => {
    expect(idleUnread(5, 'ThrottlingException: Rate exceeded')).toBe('the idle share of 5 HTTP candidates could not be read: ThrottlingException: Rate exceeded');
    expect(idleUnread(1, 'Permission monitoring.timeSeries.list denied')).toBe('the idle share of 1 HTTP candidate could not be read: Permission monitoring.timeSeries.list denied');
    // The standalone scan's own text stays where the website's tests read it, in the same words.
    for (const file of ['scan.ts', 'gcp-scan.ts']) {
      expect(readFileSync(resolve(import.meta.dirname, '../src', file), 'utf8'), file)
        .toContain(idleUnread(0, '${f.error}').replace('0 HTTP candidates', "${f.ids.length} standalone candidate${f.ids.length === 1 ? '' : 's'}"));
    }
  });

  // The manager's docs quote the text the run says (docs/organization-access.md, both clouds' paragraphs).
  it('is quoted by the docs as the run says it', () => {
    const docs = readFileSync(resolve(import.meta.dirname, '../../../docs/organization-access.md'), 'utf8').replace(/\s+/g, ' ');
    expect(docs.split(idleUnread(5, '')).length - 1).toBe(2);
    expect(docs).toContain('`idleReadAt`');
  });

  it('keeps the stored share with the time it was read; no time without a share, and nulls for one never stored', () => {
    expect(keptShare({ idleHours7d: 120, requests7d: 40, idleReadAt: '2026-10-03T12:00:00.000Z' })).toEqual({ idleHours7d: 120, requests7d: 40, idleReadAt: '2026-10-03T12:00:00.000Z' });
    // A share with no time known: said so, which no later scan of its region may date (a candidate gone before a scan stored
    // its time, back while the metrics fail).
    expect(keptShare({ idleHours7d: 0, requests7d: 1200 })).toEqual({ idleHours7d: 0, requests7d: 1200, idleUndated: true });
    expect(keptShare({ idleHours7d: 0, requests7d: 1200, idleUndated: true })).toEqual({ idleHours7d: 0, requests7d: 1200, idleUndated: true });
    expect(keptShare({ idleHours7d: 9, requests7d: 3, idleUndated: true, idleReadAt: '2026-10-03T12:00:00.000Z' })).toEqual({ idleHours7d: 9, requests7d: 3, idleReadAt: '2026-10-03T12:00:00.000Z' });
    expect(keptShare({ idleHours7d: null, requests7d: null, idleReadAt: '2026-10-03T12:00:00.000Z' })).toEqual({ idleHours7d: null, requests7d: null });
    expect(keptShare(undefined)).toEqual({ idleHours7d: null, requests7d: null });
  });

  it('was read when its candidate says (a kept share), else at its region\'s last scan; no time without a share, in a region the state does not name, or once gone', () => {
    const scan = { regions: { 'eu-west-1': { scannedAt: '2026-10-04T12:00:00.000Z', emptyRuns: 0 } } };
    const c = { region: 'eu-west-1', idleHours7d: 100 };
    expect(idleReadAtOf(c, scan)).toBe('2026-10-04T12:00:00.000Z');
    expect(idleReadAtOf({ ...c, idleReadAt: '2026-10-01T12:00:00.000Z' }, scan)).toBe('2026-10-01T12:00:00.000Z');
    expect(idleReadAtOf({ ...c, idleHours7d: 0 }, scan)).toBe('2026-10-04T12:00:00.000Z');
    expect([idleReadAtOf({ ...c, idleHours7d: null }, scan), idleReadAtOf({ ...c, region: 'eu-west-3' }, scan), idleReadAtOf(c, null)]).toEqual([undefined, undefined, undefined]);
    // Gone: its region's later scans did not read it; a share kept before it went keeps its time.
    expect(idleReadAtOf({ ...c, goneAt: '2026-10-04T12:00:00.000Z' }, scan)).toBeUndefined();
    expect(idleReadAtOf({ ...c, goneAt: '2026-10-04T12:00:00.000Z', idleReadAt: '2026-10-01T12:00:00.000Z' }, scan)).toBe('2026-10-01T12:00:00.000Z');
    // A kept share with no time known: none, whatever its region's scans say since.
    expect(idleReadAtOf({ ...c, idleUndated: true }, scan)).toBeUndefined();
  });

  // lifecycle.ts: a stored candidate a scan of its region did not find or did not look for.
  it('a share its region\'s scan did not read is a kept one: the time of the scan before, its own when it has one, said undated with none known', () => {
    const before = { regions: { 'eu-west-1': { scannedAt: '2026-10-04T12:00:00.000Z', emptyRuns: 0 } } };
    const c = { id: 'a', region: 'eu-west-1', idleHours7d: 100 };
    expect(unreadShare(c, before)).toEqual({ ...c, idleReadAt: '2026-10-04T12:00:00.000Z' });
    expect(unreadShare({ ...c, region: 'eu-west-3' }, before)).toEqual({ ...c, region: 'eu-west-3', idleUndated: true });
    expect(unreadShare(c, null)).toEqual({ ...c, idleUndated: true });
    // Nothing to add: the same candidate, which the run then does not write.
    for (const same of [{ ...c, idleReadAt: '2026-10-01T12:00:00.000Z' }, { ...c, idleUndated: true as const }, { ...c, idleHours7d: null }]) expect(unreadShare(same, before)).toBe(same);
  });
});
