// Discovery Lambda, the steps of the discovery state machine (scale design §5): { step: 'plan', input: { source, by } },
// { step: 'account', runId, account } (one per account, in a Distributed Map), { step: 'finalize', plan }, and
// { step: 'abandon', plan, error } when finalize failed. Without a step, a whole run in process (the accounts one after
// another).
import { DynamoDBClient, GetItemCommand } from '@aws-sdk/client-dynamodb';
import { OrganizationsClient } from '@aws-sdk/client-organizations';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { commandCheck, createAssumeRole, discoveryOnlyOf, ec2For, enabledRegionsOf, kubernetesPorts, organizationsPort, regionalClients, scanPorts, trailCovers, trailsPort, type Credentials } from './aws.js';
import { abandonRun, finalizeRun, planRun, refreshAccounts, runDiscovery, runSummary, scanAccount, type Logger, type RunDeps, type RunPlan } from './run.js';
import { scanRegion } from './scan.js';
import { createRecords } from '../../operations/src/records.js';
import { createFleetStore } from '../../fleet/src/store.js';
import { createGoogle, createGoogleSource, type GoogleConnection } from '@dormeto/google';
import { createProxyPrefixes } from './proxy-prefix.js';
import { requestsStep } from './requests-step.js';
import { activityStep } from './activity-step.js';
import { googleActivityStep } from './gcp-activity.js';
import { routeOf } from './route.js';
import { createStore } from './store.js';

const region = process.env.AWS_REGION ?? 'eu-west-1';
const roleName = process.env.ROLE_NAME ?? 'DmtDiscoveryRole';
// The command role of each account, checked by the access check function (it runs as the operations role, which the role
// trusts; packaging design §3). Discovery may invoke that function only.
const lambda = new LambdaClient({ region, maxAttempts: 2, requestHandler: { connectionTimeout: 3_000, requestTimeout: 30_000 } });
const accessCheck = process.env.ACCESS_CHECK_FUNCTION ?? '';
const invokeCheck = async (payload: Record<string, unknown>) => {
  const out = await lambda.send(new InvokeCommand({ FunctionName: accessCheck, Payload: Buffer.from(JSON.stringify(payload)) }));
  const text = out.Payload ? Buffer.from(out.Payload).toString('utf8') : 'null';
  if (out.FunctionError) throw new Error((JSON.parse(text) as { errorMessage?: string }).errorMessage ?? out.FunctionError);
  return JSON.parse(text) as unknown;
};
// A run holds its lock for the state machine's whole time limit (3 hours).
const dynamo = new DynamoDBClient({});
const store = createStore({ dynamo, table: process.env.TABLE ?? '', lockMs: 3 * 3_600_000 });
const sts = new STSClient({ region });
// Organizations is a global service served from us-east-1.
const organizations = organizationsPort(new OrganizationsClient({ region: 'us-east-1' }));
const write = (level: string) => (event: string, data: object = {}) => console.log(JSON.stringify({ level, event, ...data }));
const log: Logger = { info: write('info'), warn: write('warn'), error: write('error') };
// The routers the manager knows (Terraform's in ROUTERS, the installed ones in the table, those that report to it in the
// fleet's summaries), whose proxies serve the private clusters: read once a minute at most, for the accounts of a run.
const records = createRecords({ dynamo, table: process.env.TABLE ?? '' });
const fleet = createFleetStore({ dynamo, table: process.env.TABLE ?? '' });
const terraformRouters = JSON.parse(process.env.ROUTERS || '[]') as Parameters<typeof createProxyPrefixes>[0]['terraform'];
const proxyPrefix = createProxyPrefixes({ terraform: terraformRouters, records, fleet, log });
// The Google Cloud connection (`DISC#GOOGLE`, written by `dormeto gcp connect`), read at each plan, project step, finalize and requests step; one Google instance
// per execution environment keeps its tokens between invocations.
const googleSource = createGoogleSource({
  async read() {
    const item = (await dynamo.send(new GetItemCommand({ TableName: process.env.TABLE ?? '', Key: { pk: { S: 'T#default' }, sk: { S: 'DISC#GOOGLE' } }, ConsistentRead: true }))).Item;
    return item?.data?.S ? (JSON.parse(item.data.S) as GoogleConnection) : null;
  },
  create: (connection) => createGoogle({ connection }),
});
// Dev only: a synthetic organization of this many accounts added to the real one (acceptance at scale).
const synthetic = Number(process.env.SYNTHETIC_ACCOUNTS ?? 0);
let managerAccount: string | undefined;

type Event =
  | { step: 'plan'; input?: { source?: string; by?: string } }
  | { step: 'account'; runId: string; account: string }
  | { step: 'finalize'; plan: RunPlan }
  | { step: 'abandon'; plan: RunPlan; error?: string }
  // The idle window advisor's requests of a workload (R10), for the API.
  | { step: 'requests'; account: string; region: string; targetGroupArn: string; days: number }
  // A Google Cloud workload's (paths as its WS# row holds them): Cloud Monitoring's counts.
  | { step: 'requests'; account: string; region: string; backendService: string; wakerBackendService: string; urlMap: string; lb: { kind: string; region?: string }; days: number }
  | { step?: undefined; source?: string; by?: string; action?: string }
  // Forwarded load balancer changes, in batches from the refresh queue (packaging design §5).
  | { step?: undefined; Records: { messageId: string; body: string }[] };

const trigger = (e: { source?: string; by?: string } = {}) => ({ source: e.source === 'manual' ? 'manual' as const : 'schedule' as const, ...(e.by ? { by: e.by } : {}) });

const assumeDiscovery = createAssumeRole({ sts, roleName, sessionName: `dmt-${process.env.ENV ?? 'dev'}-discovery` });

export const handler = async (event: Event = {}, context?: { getRemainingTimeInMillis(): number }) => {
  // An unknown step is refused, never taken for a whole run.
  const route = routeOf(event);
  if (route === 'requests') {
    return requestsStep({
      google: googleSource,
      aws: async (account, where) => {
        const ports = scanPorts(regionalClients(await assumeDiscovery(account), where));
        return { elbv2: ports.elbv2, cloudwatch: ports.cloudwatch! };
      },
    }, event as Record<string, unknown>, Date.now());
  }
  if (route === 'activity' && (event as { cloud?: unknown }).cloud === 'gcp') {
    // A Google Cloud workload's (plan 5): Cloud Monitoring as the discovery account.
    const current = await googleSource.current();
    if (!current) throw new Error('no Google Cloud connection: dormeto gcp connect makes one');
    const e = event as Record<string, unknown>;
    return googleActivityStep((method, url, body) => current.google.call('discovery', method, url, body), {
      project: String(e.account), backends: e.backends as never, settings: (e.settings ?? {}) as never, days: e.days as number, now: Date.now(),
    });
  }
  if (route === 'activity') {
    return activityStep(async (account, where) => ({ cloudwatch: scanPorts(regionalClients(await assumeDiscovery(account), where)).cloudwatch! }), event as Record<string, unknown>, Date.now());
  }
  managerAccount ??= (await sts.send(new GetCallerIdentityCommand({}))).Account ?? '';
  const deps: RunDeps = {
    store,
    organizations,
    managerAccount,
    defaultMode: process.env.DISCOVERY_MODE,
    roleName,
    assumeRole: assumeDiscovery,
    ...(accessCheck ? { assumeCommand: commandCheck(invokeCheck) } : {}),
    enabledRegions: (credentials) => enabledRegionsOf(ec2For(credentials as Credentials, region)),
    scan: async (credentials, where, options) => scanRegion({
      ...scanPorts(regionalClients(credentials as Credentials, where.region)),
      kubernetes: kubernetesPorts(credentials as Credentials, where.region, undefined, undefined, await proxyPrefix(where)),
    }, where, { storedIdle: options?.storedIdle, log, onProblems: options?.onProblems, standalone: options?.standalone === true, onStandalone: options?.onStandalone }),
    trails: (credentials, region) => trailCovers(trailsPort(credentials as Credentials, region), region),
    discoveryOnly: (credentials) => discoveryOnlyOf(credentials as Credentials, roleName),
    ...(synthetic > 0 ? { synthetic: { accounts: synthetic } } : {}),
    google: {
      connection: googleSource.connection,
      env: process.env.ENV ?? 'dev',
      call: (method, url, body) => googleSource.call('discovery', method, url, body),
      registry: { list: () => records.listRouters(), put: (r) => records.putRouter(r), delete: (a, r) => records.deleteRouter(a, r) },
      routerWorkloads: (account, region) => fleet.routerWorkloads(account, region),
    },
    log,
  };
  if (event.step === 'plan') {
    // Without its record: the state machine passes the plan on, small.
    const { record: _record, ...plan } = await planRun(deps, trigger(event.input));
    return plan;
  }
  if (event.step === 'account') return scanAccount(deps, { runId: event.runId, account: event.account });
  if ('Records' in event) {
    // The events not handled (another refresh runs, out of time) go back to the queue (ReportBatchItemFailures).
    const events = event.Records.map((r) => { try { return { id: r.messageId, ...(JSON.parse(r.body) as { account?: unknown; region?: unknown }) }; } catch { return { id: r.messageId }; } });
    const out = await refreshAccounts(deps, events, { deadline: Date.now() + (context?.getRemainingTimeInMillis() ?? 900_000) });
    return { batchItemFailures: out.retry.map((itemIdentifier) => ({ itemIdentifier })) };
  }
  const run = event.step === 'finalize' ? await finalizeRun(deps, event.plan)
    : event.step === 'abandon' ? await abandonRun(deps, event.plan, event.error ?? 'unknown error')
      : await runDiscovery(deps, trigger(event as { source?: string; by?: string }));
  return runSummary(run);
};
