// A candidate's idle share when the cloud's metrics fail (the cloud duplication design's B9; CloudWatch, Cloud Monitoring): the
// scan keeps the share stored, says so in the run, and the candidate holds the time that share was read.
import type { AccountScan, AnyCandidate, IdleShare } from './types.js';

// What a run says of the HTTP candidates' shares a scan could not read, on the account-region's pair: one text for both clouds,
// with the cloud's error, in the words the standalone candidates' have (scan.ts, gcp-scan.ts: the website's tests read those
// two where they are).
export const idleUnread = (count: number, error: string): string =>
  `the idle share of ${count} HTTP candidate${count === 1 ? '' : 's'} could not be read: ${error}`;

// The share a scan keeps for a candidate its cloud's metrics did not answer for: the stored one with the time it was read, or
// none; no time without a share to date. A share with no time known is said undated (a candidate gone before a scan stored
// the time, back while the metrics fail): the scans that keep it must not date it.
export function keptShare(stored: IdleShare | undefined): IdleShare {
  const { idleReadAt, idleUndated: _undated, ...share } = stored ?? { idleHours7d: null, requests7d: null };
  if (typeof share.idleHours7d !== 'number') return share;
  return idleReadAt ? { ...share, idleReadAt } : { ...share, idleUndated: true };
}

// A standalone candidate's: it has no requests.
export function keptStandaloneShare(stored: IdleShare | undefined): Omit<IdleShare, 'requests7d'> {
  const { requests7d: _requests, ...share } = keptShare(stored);
  return share;
}

type Dated = Pick<AnyCandidate, 'region' | 'idleHours7d' | 'idleReadAt' | 'idleUndated' | 'goneAt'>;

// When a candidate's idle share was read: the time it holds when a scan kept the share, else its region's last scan, which the
// account's scan state dates (a run writes only the candidates that changed, scale design §5). None without a share, in a
// region the state does not name, for a kept share with no time known, or once gone (its region's scans no longer read it).
export function idleReadAtOf(c: Dated, scan: Pick<AccountScan, 'regions'> | null | undefined): string | undefined {
  if (typeof c.idleHours7d !== 'number') return undefined;
  return c.idleReadAt ?? (c.goneAt || c.idleUndated ? undefined : scan?.regions?.[c.region]?.scannedAt);
}

// A stored candidate a scan of its region did not read the share of (lifecycle.ts: its kind not listed, the standalone scan
// off, the candidate gone): its share is a kept one from then on. before: the account's scan state before that scan, which
// dates the last one that read it. The same candidate when there is nothing to add: the run then writes nothing.
export function unreadShare<C extends Dated>(c: C, before: Pick<AccountScan, 'regions'> | null | undefined): C {
  if (typeof c.idleHours7d !== 'number' || c.idleReadAt || c.idleUndated) return c;
  const idleReadAt = idleReadAtOf(c, before);
  return idleReadAt ? { ...c, idleReadAt } : { ...c, idleUndated: true };
}
