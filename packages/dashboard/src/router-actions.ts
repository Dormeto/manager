// The Routers view's actions, explained in their tooltips: what each does, and whether it asks first.
import type { Cloud } from '@dormeto/fleet/clouds';
import { cloudWords } from './cloud-words';

// A router's upgrade from the manager, in its cloud's words (cloud-words.ts).
export const upgradeHelp = (router: string, from: string, to: string, cloud: Cloud = 'aws') =>
  `Upgrade ${router} from ${from} to ${to}: ${cloudWords(cloud).upgrade}; its workloads keep their state, settings and pauses. `
  + 'Starts at once when clicked, as an operation followed in Operations.';

// A Google Cloud router's upgrade (router upgrade design 2026-12-06 §6.3): the API's verdict says whether the manager does it
// and to which version, or the sentence that ends with the CLI's command; nothing is decided here.
type Upgradable = { upgrade?: { possible: boolean; to?: string; reason?: string; text?: string } };
// The version the manager upgrades it to; null when it does not.
export const googleUpgradeTo = (router: Upgradable): string | null => (router.upgrade?.possible && router.upgrade.to) || null;
// The sentence of an upgrade that is the CLI's; null for a router up to date, and for one the manager upgrades.
export const cliUpgradeText = (router: Upgradable): string | null => (router.upgrade && !router.upgrade.possible && router.upgrade.text) || null;
// The same beside a version, where an upgrade is offered: not for a release that names no Google Cloud image (`no-release`),
// which says its sentence of a router up to date too.
export const cliUpgradeHint = (router: Upgradable): string | null => (router.upgrade?.reason === 'no-release' ? null : cliUpgradeText(router));
// The version an upgrade started from the dashboard goes to: the verdict's for a Google Cloud router, else the manager's.
export const upgradeTarget = (router: Upgradable, available: string | null): string | null => googleUpgradeTo(router) ?? available;

export const terraformUpgradeHelp = (router: string, from: string, to: string) =>
  `${to} is available; ${router} runs ${from}. ${router} is written in Terraform, so the manager never changes it: apply its Terraform `
  + 'with the router module of the new version to upgrade it.';

export const terraformHelp = (router: string) =>
  `${router} is written in Terraform: change its settings, upgrade or uninstall it there (the router module), never from the manager. `
  + 'Pauses, naps and wakes still work from the dashboard.';

export const terraformSettingHelp = "Set in this router's Terraform: change it there and apply.";

export const upgradingHelp = (router: string, to: string | null, cloud: Cloud = 'aws') =>
  `Upgrading ${router}${to ? ` to ${to}` : ''}: ${cloudWords(cloud).upgrading}; its workloads keep their state. `
  + 'Open its steps in Operations.';

export const uninstallHelp = (router: string) =>
  `Uninstall ${router}: deletes every resource of the router (functions, table, queues, rules, roles) by AWS API calls. Asks for `
  + 'confirmation first, and is refused while the router has workloads: offboard them first.';

export const pauseHelp = (router: string) =>
  `Pause ${router}: it never naps its workloads until you resume it, or until the date you choose; requests still wake them, and `
  + 'asleep workloads are woken unless you keep them asleep. Asks for a reason first.';

export const resumeHelp = (router: string) =>
  `Resume ${router}: its workloads nap again when idle; a workload paused on its own stays paused. Starts at once when clicked.`;

export const workloadsHelp = (router: string, state: string, count: number) =>
  count === 1
    ? `1 workload ${state.toLowerCase()} on ${router}: open it`
    : `${count} workloads ${state.toLowerCase()} on ${router}: open their list`;

// A state's count chip's name: what it shows (×N) first, then the state and what a click does.
export const countLabel = (router: string, state: string, count: number) =>
  `×${count} ${state.toLowerCase()} on ${router}: ${count === 1 ? 'open it' : 'open their list'}`;

// The paused workloads' chip: every one of them while the router itself is paused.
export const pausedHelp = (router: string, count: number, routerPaused: boolean) =>
  routerPaused
    ? `Every workload of ${router} is paused with it: never napped until it is resumed; requests still wake them`
    : count === 1
      ? `1 workload paused on ${router}: never napped until resumed; requests still wake it`
      : `${count} workloads paused on ${router}: never napped until resumed; requests still wake them`;
