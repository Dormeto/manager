// A workload's fallback types (R7b; the router's `fallbackInstanceTypes`): the types its instances or VMs are tried with when
// their cloud has no capacity for their own at a wake. One text, rule and list of kinds for the onboarding dialog and for a
// workload's settings dialog (routers 0.46.0 take the list after the onboarding).
import type { Cloud } from '@dormeto/fleet/clouds';
import { cloudWords } from './cloud-words';

// The router's patterns: an EC2 instance type, a Compute Engine machine type.
const INSTANCE_TYPE = /^[a-z][a-z0-9-]*\d[a-z0-9-]*\.[a-z0-9]+$/;
const MACHINE_TYPE = /^[a-z][a-z0-9]*(-[a-z0-9]+)+$/;
const MAX = 5;

// The list a comma-separated text names, in its order.
export const fallbackTypesOf = (text: string): string[] => text.split(',').map((t) => t.trim()).filter(Boolean);
// The text of a list, as the field shows it.
export const fallbackTypesText = (types: readonly string[] | undefined): string => (types ?? []).join(', ');

// A Vuetify rule: at most 5 types of the cloud, each once; else the cloud's sentence.
export function fallbackTypesRule(types: readonly string[], cloud: Cloud | null | undefined): true | string {
  const pattern = cloud === 'gcp' ? MACHINE_TYPE : INSTANCE_TYPE;
  return (types.length <= MAX && new Set(types).size === types.length && types.every((t) => pattern.test(t))) || cloudWords(cloud).fallbacksRule;
}

// Which workloads take the list: a standalone one whose resource is an instance or a group; an HTTP one on Google Cloud (its
// router refuses a managed group's and GKE pods' in its own words), and on AWS but for a Kubernetes one.
export const takesFallbackTypes = (of: { resource?: string | null; cloud?: Cloud | null; kubernetes?: boolean }): boolean =>
  (of.resource ? of.resource === 'instance' || of.resource === 'asg' : of.cloud === 'gcp' || !of.kubernetes);
