// The first router that knows standalone workloads (the review's M8): one constant, used by the API's gate, the operations'
// preview and the dashboard, tied to the router's checkout beside the manager: its docs' "Not released yet: router X" while
// unreleased, else its package's version at least that one.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { STANDALONE_ROUTER, STANDALONE_ROUTERS } from '../src/idle-signals.js';
import { FORCE_AND_FALLBACKS_ROUTER } from '../src/clouds.js';

const ROUTER = resolve(import.meta.dirname, '../../../../router');
const DOC = resolve(ROUTER, 'docs/scenarios/standalone.md');
const core = (v: string) => v.split(/[-+]/)[0]!.split('.').map(Number);
const atLeast = (a: string, b: string) => {
  const [x, y] = [core(a), core(b)];
  const i = x.findIndex((n, k) => n !== y[k]);
  return i < 0 || x[i]! > y[i]!;
};

// What the floors must be, from the router's docs and package (final review, tests' honesty): unreleased, the version its docs
// name for both clouds; released, a version the package has reached, the same for both clouds (its one release line).
function floorProblems(doc: string, packageVersion: string, floors: { one: string; aws: string; gcp: string }): string[] {
  const named = /Not released yet: router (\d+\.\d+\.\d+)/.exec(doc)?.[1];
  const problems = [floors.aws, floors.gcp].filter((v) => v !== floors.one).map((v) => `a cloud's floor ${v} is not ${floors.one}`);
  // Released: nothing to compare with what its docs name as not released yet, a later feature's (a forced offboarding, 0.46.0).
  if (atLeast(packageVersion, floors.one)) return problems;
  if (named) return [...problems, ...(floors.one === named ? [] : [`${floors.one} is not the docs' ${named}`])];
  return [...problems, `${floors.one} is past the package's ${packageVersion}`];
}

describe('the floors\' check itself', () => {
  it('fails a drift before and after the release', () => {
    expect(floorProblems('Not released yet: router 0.42.0', '0.41.0', { one: '0.42.0', aws: '0.42.0', gcp: '0.42.0' })).toEqual([]);
    expect(floorProblems('', '0.42.0', { one: '0.42.0', aws: '0.42.0', gcp: '0.42.0' })).toEqual([]);
    expect(floorProblems('', '0.42.0', { one: '0.42.0', aws: '0.42.0', gcp: '0.43.0' })).toEqual(['a cloud\'s floor 0.43.0 is not 0.42.0']);
    expect(floorProblems('', '0.41.0', { one: '0.42.0', aws: '0.42.0', gcp: '0.42.0' })).toEqual(['0.42.0 is past the package\'s 0.41.0']);
    expect(floorProblems('Not released yet: router 0.43.0', '0.41.0', { one: '0.42.0', aws: '0.42.0', gcp: '0.42.0' })).toEqual(['0.42.0 is not the docs\' 0.43.0']);
    // A later feature its docs name as not released yet says nothing of a floor the package has reached.
    expect(floorProblems('Not released yet: router 0.46.0', '0.45.0', { one: '0.42.0', aws: '0.42.0', gcp: '0.42.0' })).toEqual([]);
    expect(floorProblems('Not released yet: router 0.46.0', '0.45.0', { one: '0.42.0', aws: '0.42.0', gcp: '0.43.0' })).toEqual(['a cloud\'s floor 0.43.0 is not 0.42.0']);
  });
});

describe.skipIf(!existsSync(DOC))('the first router that knows standalone workloads', () => {
  it('is the router\'s, on both clouds, before and after its release', () => {
    const version = (JSON.parse(readFileSync(resolve(ROUTER, 'package.json'), 'utf8')) as { version: string }).version;
    expect(floorProblems(readFileSync(DOC, 'utf8'), version, { one: STANDALONE_ROUTER, aws: STANDALONE_ROUTERS.aws, gcp: STANDALONE_ROUTERS.gcp })).toEqual([]);
  });
});

// The first router that offboards with force (AWS) and whose settings take a workload's fallback types: one constant for the
// API's and the operations' "router X is older than" sentences, tied to the two sections of the router's README that bring them.
// Exactly, while a section says "Not released yet: router X": the constant is X, neither later nor earlier (the floors' check above
// lets a floor the package has reached be, for a page that names several unreleased versions). Once the release has rewritten the
// sentence, nothing names the version any more: the constant is at most the package's.
function sinceProblems(section: string, packageVersion: string, since: string): string[] {
  const named = /Not released yet: router (\d+\.\d+\.\d+)/.exec(section)?.[1];
  if (named) return since === named ? [] : [`${since} is not the section's ${named}`];
  return atLeast(packageVersion, since) ? [] : [`${since} is past the package's ${packageVersion}`];
}

describe('the check of a version a README section names', () => {
  it('fails a constant set too low or too high before the release, and one past the package after it', () => {
    expect(sinceProblems('**A forced offboarding.** Not released yet: router 0.46.0. `offboard` takes', '0.45.0', '0.46.0')).toEqual([]);
    expect(sinceProblems('**A forced offboarding.** Not released yet: router 0.46.0. `offboard` takes', '0.45.0', '0.45.0')).toEqual(['0.45.0 is not the section\'s 0.46.0']);
    expect(sinceProblems('**A forced offboarding.** Not released yet: router 0.46.0. `offboard` takes', '0.45.0', '0.47.0')).toEqual(['0.47.0 is not the section\'s 0.46.0']);
    // A development build of the version it names changes nothing.
    expect(sinceProblems('**A forced offboarding.** Not released yet: router 0.46.0. `offboard` takes', '0.46.0-dev.1', '0.45.0')).toEqual(['0.45.0 is not the section\'s 0.46.0']);
    expect(sinceProblems('**A forced offboarding.** `offboard` takes', '0.46.0', '0.46.0')).toEqual([]);
    expect(sinceProblems('**A forced offboarding.** `offboard` takes', '0.47.1', '0.46.0')).toEqual([]);
    expect(sinceProblems('**A forced offboarding.** `offboard` takes', '0.46.0', '0.47.0')).toEqual(['0.47.0 is past the package\'s 0.46.0']);
  });
});

const README = resolve(ROUTER, 'README.md');
const SECTIONS = ['**A forced offboarding.**', '**Fallback instance types after the onboarding.**'];
// A section's start: its title and the sentence after it, where the router says what is not released yet.
const sectionOf = (readme: string, title: string) => { const at = readme.indexOf(title); return at < 0 ? null : readme.slice(at, at + title.length + 80); };
describe.skipIf(!existsSync(README) || SECTIONS.some((title) => sectionOf(readFileSync(README, 'utf8'), title) === null))('the first router that offboards with force and takes fallback types in a workload\'s settings', () => {
  it('is the one both sections of the router\'s README name while it is not released, then one its package has reached', () => {
    const version = (JSON.parse(readFileSync(resolve(ROUTER, 'package.json'), 'utf8')) as { version: string }).version;
    for (const title of SECTIONS) expect(sinceProblems(sectionOf(readFileSync(README, 'utf8'), title)!, version, FORCE_AND_FALLBACKS_ROUTER), title).toEqual([]);
  });
});
