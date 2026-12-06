// The routers the manager knows: written in Terraform (the module's routers), then installed by the manager (operations),
// each with a unique name (the AWS name is the same in every region).
import type { Cloud } from '@dormeto/fleet/clouds';
import type { InstalledRouter } from '@dormeto/operations';

export interface TerraformRouter { name: string; region: string; controller: string; account?: string }
export interface FleetRouter {
  name: string;
  region: string;
  controller: string;
  account?: string; // the manager's account until routers run in other accounts (onboarding, R4)
  cloud?: Cloud;
  source?: 'terraform' | 'manager' | 'cli'; // written in Terraform, or installed by the manager (operations)
  installed?: { version: string; build: string; at: string }; // what the manager's last install or upgrade put there
  upgradeUnfinished?: string; // a Google Cloud router's upgrade to this version by the manager ended failed or did not end (the registry's mark)
  clusters?: InstalledRouter['clusters']; // the EKS clusters of its account and region, as its operations checked them (R10.5)
}

export function fleetRouters(terraform: TerraformRouter[], installed: InstalledRouter[], managerAccount: string | undefined): FleetRouter[] {
  return [
    ...terraform.map((r) => ({ ...r, cloud: 'aws' as const, source: 'terraform' as const })),
    ...installed.filter((i) => !terraform.some((t) => (t.account ?? managerAccount) === i.account && t.region === i.region)).map((i): FleetRouter => i.cloud === 'gcp' ? {
      // The router calls itself dmtr-<region> (one per project and region); the manager adds the project.
      name: `dmtr-${i.account}-${i.region}`, region: i.region, controller: i.controller, account: i.account, cloud: 'gcp', source: 'cli',
      installed: { version: i.version, build: i.build, at: i.installedAt }, ...(i.upgradeUnfinished ? { upgradeUnfinished: i.upgradeUnfinished } : {}),
    } : {
      cloud: 'aws', name: `${i.name}${i.account === managerAccount ? '' : `-${i.account}`}-${i.region}`, region: i.region, controller: i.controller, account: i.account, source: 'manager',
      installed: { version: i.version, build: i.build, at: i.installedAt }, ...(i.clusters ? { clusters: i.clusters } : {}),
    }),
  ];
}
