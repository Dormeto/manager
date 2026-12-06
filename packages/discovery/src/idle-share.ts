// A candidate's idle share when the cloud's metrics fail (the cloud duplication design's B9; CloudWatch, Cloud Monitoring): the
// scan keeps the share stored, says so in the run, and the candidate holds the time that share was read.
import type { AccountScan, AnyCandidate, IdleShare } from './types.js';

// What a run says of the HTTP candidates' shares a scan could not read, on the account-region's pair: one text for both clouds,
// with the cloud's error, in the words the standalone candidates' have (scan.ts, gcp-scan.ts: the website's tests read those
// two where they are).
export const idleUnread = (count: number, error: string): string =>
  `the idle share of ${count} HTTP candidate${count === 1 ? '' : 's'} could not be read: ${error}`;

// The share a scan keeps for a candidate its cloud's metrics did not answer for: the stored one with the time it was read, or
// none; no time without a share to date.
export function keptShare(stored: IdleShare | undefined): IdleShare {
  const { idleReadAt, ...share } = stored ?? { idleHours7d: null, requests7d: null };
  return idleReadAt && typeof share.idleHours7d === 'number' ? { ...share, idleReadAt } : share;
}

// When a candidate's idle share was read: the time it holds when a scan kept the share, else its region's last scan, which the
// account's scan state dates (a run writes only the candidates that changed, scale design §5). None without a share, in a
// region the state does not name, or once gone (its region's scans no longer read it).
export function idleReadAtOf(c: Pick<AnyCandidate, 'region' | 'idleHours7d' | 'idleReadAt' | 'goneAt'>, scan: Pick<AccountScan, 'regions'> | null | undefined): string | undefined {
  if (typeof c.idleHours7d !== 'number') return undefined;
  return c.idleReadAt ?? (c.goneAt ? undefined : scan?.regions?.[c.region]?.scannedAt);
}
