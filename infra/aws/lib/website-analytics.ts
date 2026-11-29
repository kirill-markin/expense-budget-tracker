import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as sources from "aws-cdk-lib/aws-lambda-event-sources";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as sqs from "aws-cdk-lib/aws-sqs";
import { Construct } from "constructs";
import { parseCountryAllowlist } from "@expense-budget-tracker/agent-shared/website-analytics-policy";
import type { LambdaImageCodeFactory } from "./lambda-image-candidates";

export const EDGE_SECRET_NAME = "expense-tracker/website-analytics-edge-proof";
const SIGNING_SECRET_NAME = "expense-tracker/website-analytics-signing-keys";
const COLLECTOR_CONCURRENCY = 12;

export type WebsiteAnalyticsSettings = Readonly<{
  enabled: boolean;
  retentionEnabled: boolean;
  consentExempt: string;
  dailyHash: string;
  aggregate: string;
}>;

export function readWebsiteAnalyticsSettings(scope: Construct): WebsiteAnalyticsSettings {
  const read = (key: string): string => {
    const value: unknown = scope.node.tryGetContext(key);
    if (value === undefined) return "";
    if (typeof value !== "string") throw new Error(`CDK context ${key} must be a string`);
    return value.trim();
  };
  const toggle = (key: string): boolean => {
    const value = read(key);
    if (value === "" || value === "false") return false;
    if (value === "true") return true;
    throw new Error(`CDK context ${key} must be true or false`);
  };
  const enabled = toggle("websiteAnalyticsEnabled");
  const retentionEnabled = toggle("websiteAnalyticsRetentionEnabled");
  if (enabled && !retentionEnabled) throw new Error("Website analytics collection requires retention to be enabled");

  const consentExempt = read("websiteAnalyticsConsentExemptCountries");
  const dailyHash = read("websiteAnalyticsDailyHashCountries");
  const aggregate = read("websiteAnalyticsAggregateCountries");
  parseCountryAllowlist(consentExempt);
  const daily = parseCountryAllowlist(dailyHash);
  if (Array.from(parseCountryAllowlist(aggregate)).some((country) => daily.has(country))) {
    throw new Error("Website analytics daily hash and aggregate country lists must be disjoint");
  }

  return { enabled, retentionEnabled, consentExempt, dailyHash, aggregate };
}

type DbUse = "writer" | "retention" | "coverage";
export type WebsiteAnalyticsDbSecrets = Readonly<Record<DbUse, secretsmanager.Secret>>;

export function websiteAnalyticsDbSecrets(scope: Construct): WebsiteAnalyticsDbSecrets {
  const create = (use: DbUse): secretsmanager.Secret => new secretsmanager.Secret(scope, `${use}DbSecret`, {
    secretName: `expense-tracker/product-events-${use}-db-password`,
    generateSecretString: {
      secretStringTemplate: JSON.stringify({ username: `product_events_${use}` }),
      generateStringKey: "password",
      excludePunctuation: true,
      passwordLength: 32,
    },
  });
  return { writer: create("writer"), retention: create("retention"), coverage: create("coverage") };
}

type WebsiteAnalyticsProps = Readonly<{
  sentryEnvironment: Readonly<Record<string, string>>;
  vpc: ec2.Vpc;
  dbSecurityGroup: ec2.SecurityGroup;
  dbHost: string;
  dbSecrets: WebsiteAnalyticsDbSecrets;
  settings: WebsiteAnalyticsSettings;
  edgeCidrs: readonly string[];
}>;

export type WebsiteAnalyticsResources = Readonly<{
  collector: lambda.DockerImageFunction;
  writer: lambda.DockerImageFunction;
  retention: lambda.DockerImageFunction;
  coverage: lambda.DockerImageFunction;
  queue: sqs.Queue;
  deadLetters: sqs.Queue;
}>;

export function websiteAnalytics(
  scope: Construct,
  props: WebsiteAnalyticsProps,
  imageCode: LambdaImageCodeFactory,
): WebsiteAnalyticsResources {
  const { vpc, dbSecrets, settings } = props;
  const stack = cdk.Stack.of(scope);
  const queueName = "expense-tracker-website-analytics";
  const sourceArn = stack.formatArn({ service: "sqs", resource: queueName });
  const deadLetters = new sqs.Queue(scope, "DeadLetters", {
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    retentionPeriod: cdk.Duration.days(3),
    redriveAllowPolicy: {
      redrivePermission: sqs.RedrivePermission.BY_QUEUE,
      sourceQueues: [sqs.Queue.fromQueueArn(scope, "RedriveSource", sourceArn)],
    },
  });
  const queue = new sqs.Queue(scope, "Queue", {
    queueName,
    encryption: sqs.QueueEncryption.SQS_MANAGED,
    enforceSSL: true,
    maxMessageSizeBytes: 2048,
    retentionPeriod: cdk.Duration.days(1),
    visibilityTimeout: cdk.Duration.minutes(3),
    deadLetterQueue: { queue: deadLetters, maxReceiveCount: 5 },
  });

  const create = (
    id: string, image: Parameters<LambdaImageCodeFactory>[0], options: lambda.FunctionOptions,
  ): lambda.DockerImageFunction => {
    const logGroup = new logs.LogGroup(scope, `${id}Log`, {
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const role = options.vpc === undefined ? new iam.Role(scope, `${id}Role`, {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    }) : undefined;
    if (role !== undefined) logGroup.grantWrite(role);
    return new lambda.DockerImageFunction(scope, id, {
      ...options, role, logGroup,
      code: imageCode(image),
      architecture: lambda.Architecture.X86_64,
      tracing: lambda.Tracing.DISABLED,
      memorySize: 256,
    });
  };
  const collector = create("Collector", "website-analytics-collector", {
    reservedConcurrentExecutions: COLLECTOR_CONCURRENCY,
    timeout: cdk.Duration.seconds(8),
    environment: {
      ...props.sentryEnvironment,
      ANALYTICS_ENABLED: String(settings.enabled),
      ANALYTICS_EDGE_CIDRS: props.edgeCidrs.join(","),
      ANALYTICS_EDGE_SECRET_ARN: stack.formatArn({ service: "secretsmanager", resource: "secret", resourceName: EDGE_SECRET_NAME, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME }),
      ANALYTICS_SIGNING_SECRET_ARN: stack.formatArn({ service: "secretsmanager", resource: "secret", resourceName: SIGNING_SECRET_NAME, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME }),
      ANALYTICS_QUEUE_URL: queue.queueUrl,
      ANALYTICS_CONSENT_EXEMPT_COUNTRIES: settings.consentExempt,
      ANALYTICS_DAILY_HASH_COUNTRIES: settings.dailyHash,
      ANALYTICS_AGGREGATE_COUNTRIES: settings.aggregate,
    },
  });
  collector.addToRolePolicy(new iam.PolicyStatement({
    actions: ["secretsmanager:GetSecretValue"],
    resources: [EDGE_SECRET_NAME, SIGNING_SECRET_NAME].map((name) => stack.formatArn({
      service: "secretsmanager", resource: "secret", resourceName: `${name}-??????`, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME,
    })),
  }));
  collector.addToRolePolicy(new iam.PolicyStatement({ actions: ["sqs:SendMessage"], resources: [queue.queueArn] }));

  const workers = new ec2.SecurityGroup(scope, "WorkersSg", {
    vpc, allowAllOutbound: false, description: "Website analytics private functions",
  });
  const endpointSg = new ec2.SecurityGroup(scope, "SecretsEndpointSg", {
    vpc, allowAllOutbound: false, description: "Website analytics Secrets Manager endpoint",
  });
  workers.connections.allowTo(props.dbSecurityGroup, ec2.Port.tcp(5432), "Website analytics to Postgres");
  workers.connections.allowTo(endpointSg, ec2.Port.tcp(443), "Website analytics to Secrets Manager");
  const privateSubnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
  const secretsEndpoint = vpc.addInterfaceEndpoint("WebsiteAnalyticsSecretsEndpoint", {
    service: ec2.InterfaceVpcEndpointAwsService.SECRETS_MANAGER,
    subnets: privateSubnets,
    securityGroups: [endpointSg],
    privateDnsEnabled: false,
    open: false,
  });
  secretsEndpoint.addToPolicy(new iam.PolicyStatement({
    principals: [new iam.AnyPrincipal()],
    actions: ["secretsmanager:GetSecretValue"],
    resources: Object.values(dbSecrets).map((secret) => secret.secretArn),
  }));
  // The first endpoint DNS entry is the regional hosted-zone-id:DNS-name pair.
  // Using that DNS name avoids changing Secrets Manager resolution for other workloads.
  const endpointDns = cdk.Fn.select(1, cdk.Fn.split(":", cdk.Fn.select(0, secretsEndpoint.vpcEndpointDnsEntries)));
  const privateFunction = (
    id: string, image: Parameters<LambdaImageCodeFactory>[0], use: DbUse, seconds: number, concurrency: number,
  ): lambda.DockerImageFunction => {
    const secret = dbSecrets[use];
    const fn = create(id, image, {
      vpc,
      vpcSubnets: privateSubnets,
      securityGroups: [workers],
      retryAttempts: 0,
      timeout: cdk.Duration.seconds(seconds),
      reservedConcurrentExecutions: concurrency,
      environment: {
        [`ANALYTICS_${use.toUpperCase()}_DB_SECRET_ARN`]: secret.secretArn,
        ANALYTICS_DB_HOST: props.dbHost,
        ANALYTICS_DB_NAME: "tracker",
        AWS_ENDPOINT_URL_SECRETS_MANAGER: `https://${endpointDns}`,
        NODE_EXTRA_CA_CERTS: "/var/task/rds-global-bundle.pem",
      },
    });
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ["secretsmanager:GetSecretValue"],
      resources: [secret.secretArn],
      conditions: { StringEquals: { "aws:SourceVpce": secretsEndpoint.vpcEndpointId } },
    }));
    return fn;
  };
  const writer = privateFunction("Writer", "website-analytics-writer", "writer", 30, 2);
  writer.addEventSource(new sources.SqsEventSource(queue, {
    batchSize: 5, maxConcurrency: 2, reportBatchItemFailures: true,
  }));
  const retention = privateFunction("Retention", "website-analytics-retention", "retention", 10, 1);
  new events.Rule(scope, "RetentionSchedule", {
    enabled: settings.retentionEnabled,
    schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
    targets: [new targets.LambdaFunction(retention, { retryAttempts: 0, event: events.RuleTargetInput.fromObject({}) })],
  });
  const coverage = privateFunction("Coverage", "website-analytics-coverage", "coverage", 10, 1);

  for (const [id, fn] of [
    ["Collector", collector], ["Writer", writer], ["Retention", retention], ["Coverage", coverage],
  ] as const) new cdk.CfnOutput(stack, `WebsiteAnalytics${id}FunctionArn`, { value: fn.functionArn });
  new cdk.CfnOutput(stack, "WebsiteAnalyticsQueueName", { value: queue.queueName });
  new cdk.CfnOutput(stack, "WebsiteAnalyticsDeadLetterQueueName", { value: deadLetters.queueName });

  return { collector, writer, retention, coverage, queue, deadLetters };
}
