import assert from "node:assert/strict";
import test from "node:test";
import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as sns from "aws-cdk-lib/aws-sns";
import { Match, Template } from "aws-cdk-lib/assertions";
import { Construct } from "constructs";
import { apiGateway } from "./api-gateway";
import { lambdaImageCode } from "./lambda-image-candidates";
import { applyLocalContext } from "./local-context";
import { readCloudflareCidrs } from "./cloudflare-cidrs";
import { readNentafDomains } from "./nentaf-domains";
import { readWebsiteAnalyticsSettings, websiteAnalytics, websiteAnalyticsDbSecrets } from "./website-analytics";
import { websiteAnalyticsMonitoring } from "./website-analytics-monitoring";
import { bindSentryBackend, readSentryDeployment } from "./sentry-deployment";

const edgeCidrs = readCloudflareCidrs();
const certificateArn = "arn:aws:acm:eu-central-1:123456789012:certificate/00000000-0000-0000-0000-000000000000";
const backendDsnSecretArn = "arn:aws:secretsmanager:eu-central-1:123456789012:secret:sentry-backend-abcdef";
const release = "645a2b9f5bc5becfe2d3bd5b259e5773c933c124";
const { backend } = readSentryDeployment({
  SENTRY_BACKEND_DSN_SECRET_ARN: backendDsnSecretArn,
  SENTRY_RELEASE: release,
});

function fixture(context: Readonly<Record<string, string | boolean>>) {
  const stack = new cdk.Stack(new cdk.App({ context: {
    nentafDomainName: "nentaf.com",
    nentafCertificateArn: certificateArn,
    nentafApiCertificateArn: certificateArn,
    nentafMcpCertificateArn: certificateArn,
    ...context,
  } }), "AnalyticsTest", { env: { account: "123456789012", region: "eu-central-1" } });
  const settings = readWebsiteAnalyticsSettings(stack);
  const scope = new Construct(stack, "WebsiteAnalytics");
  const vpc = new ec2.Vpc(stack, "Vpc", {
    natGateways: 0,
    subnetConfiguration: [{ name: "private", subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS }],
  });
  const dbSecurityGroup = new ec2.SecurityGroup(stack, "DbSg", { vpc });
  const dbSecrets = websiteAnalyticsDbSecrets(scope);
  const repository = ecr.Repository.fromRepositoryName(stack, "ImageRepository", "fixture");
  const { lambdaEnvironment } = bindSentryBackend(stack, backend);
  const functions = websiteAnalytics(scope, {
    sentryEnvironment: lambdaEnvironment,
    vpc, dbSecurityGroup, dbSecrets, settings, dbHost: "database.example.local",
    edgeCidrs: [...edgeCidrs.v4, ...edgeCidrs.v6],
  }, (name) => lambda.DockerImageCode.fromEcr(repository, { tagOrDigest: name }));

  const authorizerFn = new lambda.DockerImageFunction(stack, "Authorizer", {
    code: lambda.DockerImageCode.fromEcr(repository, { tagOrDigest: "authorizer" }),
  });
  const sqlApiFn = new lambda.DockerImageFunction(stack, "SqlApi", {
    code: lambda.DockerImageCode.fromEcr(repository, { tagOrDigest: "api" }),
  });
  const { restApi, analyticsAccessLog } = apiGateway(stack, {
    authorizerFn, sqlApiFn, baseDomain: "legacy.example", apiCertificateArn: certificateArn,
    nentaf: readNentafDomains(stack, "legacy.example", "origin-fixture"),
    websiteAnalytics: { collector: functions.collector, edgeCidrs, enabled: settings.enabled },
  });
  assert.ok(analyticsAccessLog);
  websiteAnalyticsMonitoring(scope, functions, analyticsAccessLog, settings.retentionEnabled, new sns.Topic(stack, "Alerts"));
  return { template: Template.fromStack(stack), stack, functions, restApi, dbSecurityGroup, dbSecrets };
}

test("only the dedicated Regional analytics stage invokes the collector", () => {
  const { template, stack, functions, restApi } = fixture({});
  const [analyticsId] = Object.keys(template.findResources("AWS::ApiGateway::RestApi", {
    Properties: { Name: "expense-tracker-website-analytics" },
  }));
  assert.ok(analyticsId);
  template.hasResourceProperties("AWS::ApiGateway::RestApi", {
    Name: "expense-tracker-website-analytics",
    DisableExecuteApiEndpoint: true,
    EndpointConfiguration: { Types: ["REGIONAL"] },
    BinaryMediaTypes: Match.absent(),
  });
  template.hasResourceProperties("AWS::ApiGateway::DomainName", { DomainName: "api.nentaf.com", SecurityPolicy: "TLS_1_2" });
  const [analyticsStageId] = Object.keys(template.findResources("AWS::ApiGateway::Stage", {
    Properties: { StageName: "analytics", RestApiId: { Ref: analyticsId } },
  }));
  const [nentafDomainId] = Object.keys(template.findResources("AWS::ApiGateway::DomainName", {
    Properties: { DomainName: "api.nentaf.com" },
  }));
  assert.ok(analyticsStageId && nentafDomainId);
  template.hasResourceProperties("AWS::ApiGateway::BasePathMapping", {
    DomainName: { Ref: nentafDomainId }, BasePath: "analytics", RestApiId: { Ref: analyticsId }, Stage: { Ref: analyticsStageId },
  });
  template.hasResourceProperties("AWS::ApiGateway::BasePathMapping", {
    DomainName: { Ref: nentafDomainId }, BasePath: "v1", RestApiId: stack.resolve(restApi.restApiId), Stage: stack.resolve(restApi.deploymentStage.stageName),
  });
  template.hasResourceProperties("AWS::ApiGateway::Method", {
    RestApiId: stack.resolve(restApi.restApiId), HttpMethod: "POST", AuthorizationType: "CUSTOM",
  });
  const methods = Object.values(template.findResources("AWS::ApiGateway::Method", {
    Properties: { RestApiId: { Ref: analyticsId } },
  }));
  const resources = template.findResources("AWS::ApiGateway::Resource");
  const routes = methods.map(({ Properties }) => {
    assert.equal(Properties.Integration.Type, "AWS_PROXY");
    assert.equal(Properties.Integration.TimeoutInMillis, 10000);
    assert.equal(Properties.AuthorizationType, "NONE");
    const resource = resources[Properties.ResourceId.Ref];
    return `${Properties.HttpMethod} /${resource?.Properties.PathPart}`;
  }).sort();
  assert.deepEqual(routes, ["GET /visitor", "OPTIONS /events", "OPTIONS /visitor", "POST /events", "POST /visitor"]);
  const collectorPermissions = Object.values(template.findResources("AWS::Lambda::Permission", {
    Properties: { FunctionName: stack.resolve(functions.collector.functionArn) },
  }));
  assert.equal(collectorPermissions.length, routes.length);
  for (const route of routes) {
    const [method, resource] = route.split(" ");
    assert.ok(collectorPermissions.some(({ Properties }) =>
      Properties.Principal === "apigateway.amazonaws.com"
      && JSON.stringify(Properties.SourceArn).includes(`/analytics/${method}${resource}`)
    ));
  }
  const [stage] = Object.values(template.findResources("AWS::ApiGateway::Stage", { Properties: { StageName: "analytics" } }));
  assert.ok(stage);
  const [loggingAccountId, ...otherAccounts] = Object.keys(template.findResources("AWS::ApiGateway::Account"));
  assert.ok(loggingAccountId);
  assert.deepEqual(otherAccounts, []);
  assert.ok(stage.DependsOn.includes(loggingAccountId));
  assert.equal(stage.Properties.CacheClusterEnabled, false);
  assert.equal(stage.Properties.TracingEnabled, false);
  for (const settings of stage.Properties.MethodSettings) {
    assert.equal(settings.CachingEnabled, false);
    assert.equal(settings.DataTraceEnabled, false);
    assert.equal(settings.LoggingLevel, "OFF");
    assert.ok(settings.ThrottlingRateLimit > 0 && settings.ThrottlingBurstLimit > 0);
  }
  assert.ok(stage.Properties.MethodSettings.some((setting: Record<string, string | number>) =>
    setting.ResourcePath === "/~1events" && setting.HttpMethod === "POST" && setting.ThrottlingRateLimit === 2));
  const format = JSON.parse(stage.Properties.AccessLogSetting.Format);
  assert.deepEqual(Object.keys(format), ["requestId", "method", "route", "status", "latency"]);
  assert.equal(format.requestId, "$context.extendedRequestId");
  assert.equal(format.route, "$context.resourcePath");
  template.hasResourceProperties("AWS::Logs::MetricFilter", {
    FilterPattern: '{ $.status = "429" }',
    LogGroupName: { Ref: Match.stringLikeRegexp("^WebsiteAnalyticsGatewayAccessLog") },
    MetricTransformations: [{ MetricName: "GatewayThrottled", MetricNamespace: "ExpenseBudgetTracker/WebsiteAnalytics", MetricValue: "1" }],
  });
  template.hasResourceProperties("AWS::CloudWatch::Alarm", { MetricName: "GatewayThrottled", EvaluationPeriods: 2, Threshold: 1 });

  template.resourceCountIs("AWS::WAFv2::LoggingConfiguration", 0);
  template.hasResourceProperties("AWS::WAFv2::IPSet", { IPAddressVersion: "IPV4", Addresses: edgeCidrs.v4, Scope: "REGIONAL" });
  template.hasResourceProperties("AWS::WAFv2::IPSet", { IPAddressVersion: "IPV6", Addresses: edgeCidrs.v6, Scope: "REGIONAL" });
  const [acl] = Object.values(template.findResources("AWS::WAFv2::WebACL"));
  assert.ok(acl);
  assert.equal(acl.Properties.VisibilityConfig.SampledRequestsEnabled, false);
  for (const rule of acl.Properties.Rules) assert.equal(rule.VisibilityConfig.SampledRequestsEnabled, false);
  const [peer, origin, body, rate] = acl.Properties.Rules;
  const peerStatements = peer.Statement.NotStatement.Statement.OrStatement.Statements;
  assert.equal(peerStatements.length, 2);
  peerStatements.forEach((statement: { IPSetReferenceStatement: { IPSetForwardedIPConfig?: unknown } }) =>
    assert.equal(statement.IPSetReferenceStatement.IPSetForwardedIPConfig, undefined));
  assert.equal(origin.Statement.NotStatement.Statement.ByteMatchStatement.SearchString, "https://nentaf.com");
  assert.equal(body.Statement.SizeConstraintStatement.Size, 2048);
  assert.equal(body.Statement.SizeConstraintStatement.FieldToMatch.Body.OversizeHandling, "MATCH");
  assert.equal(rate.Statement.RateBasedStatement.AggregateKeyType, "CONSTANT");
  assert.equal(rate.Statement.RateBasedStatement.EvaluationWindowSec, 60);
  assert.ok(rate.Statement.RateBasedStatement.Limit <= 900);
  const [association] = Object.values(template.findResources("AWS::WAFv2::WebACLAssociation"));
  assert.ok(association);
  assert.match(JSON.stringify(association.Properties.ResourceArn), /\/stages\/analytics/u);
  assert.ok(JSON.stringify(association.Properties.ResourceArn).includes(analyticsId));
});

test("collector can publish but has no VPC or database access, private functions have separate scoped roles", () => {
  const { template, stack, functions, dbSecurityGroup, dbSecrets } = fixture({});
  const { collector, writer, retention, coverage, queue, deadLetters } = functions;
  const fnProperties = (fn: lambda.DockerImageFunction) => {
    const resource = fn.node.defaultChild;
    assert.ok(resource instanceof lambda.CfnFunction);
    const properties = template.findResources("AWS::Lambda::Function")[stack.getLogicalId(resource)]?.Properties;
    assert.ok(properties);
    return properties;
  };
  for (const fn of [collector, writer, retention, coverage]) {
    const { Environment: { Variables: env } } = fnProperties(fn);
    assert.deepEqual(Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith("SENTRY_"))), fn === collector ? {
      SENTRY_DSN: `{{resolve:secretsmanager:${backendDsnSecretArn}:SecretString:::}}`,
      SENTRY_ENVIRONMENT: "production",
    } : {});
  }
  const collectorEnv = fnProperties(collector).Environment.Variables;
  assert.equal(collectorEnv.ANALYTICS_ENABLED, "false");
  assert.equal(collectorEnv.ANALYTICS_VISITOR_POLICY, "configured");
  assert.equal(collectorEnv.ANALYTICS_CONSENT_EXEMPT_COUNTRIES, "");
  assert.equal(collectorEnv.ANALYTICS_DAILY_HASH_COUNTRIES, "");
  assert.equal(collectorEnv.ANALYTICS_AGGREGATE_COUNTRIES, "");
  assert.equal(collectorEnv.ANALYTICS_EDGE_CIDRS, [...edgeCidrs.v4, ...edgeCidrs.v6].join(","));
  assert.equal(Object.keys(collectorEnv).some((key) => key.includes("DB_")), false);
  assert.equal(fnProperties(collector).VpcConfig, undefined);
  const collectorPolicy = template.findResources("AWS::IAM::Policy", {
    Properties: { Roles: [stack.resolve(collector.role?.roleName)] },
  });
  const [publisher] = Object.values(collectorPolicy);
  assert.ok(publisher);
  const statements = publisher.Properties.PolicyDocument.Statement;
  for (const statement of statements) {
    const actions: string[] = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    assert.ok(actions.every((action) => [
      "logs:CreateLogStream", "logs:PutLogEvents", "secretsmanager:GetSecretValue", "sqs:SendMessage",
      "dynamodb:GetItem", "dynamodb:UpdateItem",
    ].includes(action)));
  }
  const collectorRoleResource = collector.role?.node.defaultChild;
  assert.ok(collectorRoleResource && collectorRoleResource instanceof cdk.aws_iam.CfnRole);
  assert.equal(template.findResources("AWS::IAM::Role")[stack.getLogicalId(collectorRoleResource)]?.Properties.ManagedPolicyArns, undefined);
  assert.deepEqual(statements.find((statement: { Action: string }) => statement.Action === "sqs:SendMessage").Resource, stack.resolve(queue.queueArn));
  const ingressSecrets = JSON.stringify(statements.find((statement: { Action: string }) => statement.Action === "secretsmanager:GetSecretValue").Resource);
  assert.match(ingressSecrets, /website-analytics-edge-proof-\?{6}/u);
  assert.match(ingressSecrets, /website-analytics-signing-keys-\?{6}/u);
  assert.doesNotMatch(ingressSecrets, /db-password/u);

  const [workerSg] = fnProperties(writer).VpcConfig.SecurityGroupIds;
  assert.ok(collector.role);
  const roles = new Set([collector.role.roleArn]);
  for (const [name, fn] of [["writer", writer], ["retention", retention], ["coverage", coverage]] as const) {
    const properties = fnProperties(fn);
    assert.deepEqual(properties.VpcConfig.SecurityGroupIds, [workerSg]);
    assert.ok(properties.VpcConfig.SubnetIds.length > 0);
    assert.equal(properties.ReservedConcurrentExecutions, name === "writer" ? 2 : 1);
    assert.ok(fn.role && !roles.has(fn.role.roleArn));
    roles.add(fn.role.roleArn);
    const env = properties.Environment.Variables;
    assert.deepEqual(env[`ANALYTICS_${name.toUpperCase()}_DB_SECRET_ARN`], stack.resolve(dbSecrets[name].secretArn));
    assert.equal(Object.keys(env).filter((key) => key.endsWith("DB_SECRET_ARN")).length, 1);
    assert.equal(env.NODE_EXTRA_CA_CERTS, "/var/task/rds-global-bundle.pem");
    const [policy] = Object.values(template.findResources("AWS::IAM::Policy", {
      Properties: { Roles: [stack.resolve(fn.role?.roleName)] },
    }));
    assert.ok(policy);
    const principal = policy.Properties.PolicyDocument.Statement;
    const secretGrants = principal.filter((statement: { Action: string }) => statement.Action === "secretsmanager:GetSecretValue");
    assert.equal(secretGrants.length, 1);
    assert.deepEqual(secretGrants[0].Resource, stack.resolve(dbSecrets[name].secretArn));
    assert.ok(secretGrants[0].Condition.StringEquals["aws:SourceVpce"]);
    assert.doesNotMatch(JSON.stringify(principal), /sqs:SendMessage|rds[-:]|lambda:InvokeFunction/u);
    assert.equal(JSON.stringify(principal).includes("sqs:ReceiveMessage"), name === "writer");
  }
  template.hasResourceProperties("AWS::EC2::SecurityGroupIngress", {
    GroupId: stack.resolve(dbSecurityGroup.securityGroupId), SourceSecurityGroupId: workerSg,
    FromPort: 5432, ToPort: 5432, IpProtocol: "tcp",
  });
  const endpoint = Object.values(template.findResources("AWS::EC2::VPCEndpoint"))[0];
  assert.ok(endpoint);
  assert.equal(endpoint.Properties.PrivateDnsEnabled, false);
  assert.equal(endpoint.Properties.ServiceName, "com.amazonaws.eu-central-1.secretsmanager");
  assert.equal(endpoint.Properties.PolicyDocument.Statement[0].Action, "secretsmanager:GetSecretValue");
  template.hasResourceProperties("AWS::EC2::SecurityGroupIngress", {
    GroupId: endpoint.Properties.SecurityGroupIds[0], SourceSecurityGroupId: workerSg,
    FromPort: 443, ToPort: 443, IpProtocol: "tcp",
  });
  const outbound = Object.values(template.findResources("AWS::EC2::SecurityGroupEgress", {
    Properties: { GroupId: workerSg },
  }));
  assert.equal(outbound.length, 2);
  for (const { Properties } of outbound) assert.ok(Properties.DestinationSecurityGroupId);
  template.resourceCountIs("AWS::Lambda::Url", 0);
  for (const fn of [coverage, writer]) {
    assert.equal(Object.keys(template.findResources("AWS::Lambda::Permission", {
      Properties: { FunctionName: stack.resolve(fn.functionArn) },
    })).length, 0);
  }
  template.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
    EventSourceArn: stack.resolve(queue.queueArn), FunctionName: stack.resolve(writer.functionName),
    BatchSize: 5, FunctionResponseTypes: ["ReportBatchItemFailures"], ScalingConfig: { MaximumConcurrency: 2 },
  });
  template.allResourcesProperties("AWS::SQS::Queue", { SqsManagedSseEnabled: true });
  template.hasResourceProperties("AWS::SQS::Queue", {
    MaximumMessageSize: 2048, VisibilityTimeout: 180, MessageRetentionPeriod: 86400,
    RedrivePolicy: { deadLetterTargetArn: stack.resolve(deadLetters.queueArn), maxReceiveCount: 5 },
  });
  template.hasResourceProperties("AWS::Events::Rule", {
    State: "DISABLED", ScheduleExpression: "rate(5 minutes)",
    Targets: [Match.objectLike({ Arn: stack.resolve(retention.functionArn) })],
  });
  template.hasResourceProperties("AWS::Lambda::Permission", {
    FunctionName: stack.resolve(retention.functionArn), Principal: "events.amazonaws.com",
  });
});

test("daily-key expiry is always scheduled with isolated access to one encrypted record", (t) => {
  const { template, stack, functions } = fixture({});
  const { collector, dailyKeyExpiry, retention } = functions;
  const [tableId] = Object.keys(template.findResources("AWS::DynamoDB::Table"));
  assert.ok(tableId);
  template.resourceCountIs("AWS::DynamoDB::Table", 1);
  template.hasResourceProperties("AWS::DynamoDB::Table", {
    KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
    BillingMode: "PAY_PER_REQUEST",
    SSESpecification: { SSEEnabled: true, KMSMasterKeyId: Match.absent() },
    PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
    StreamSpecification: Match.absent(),
    TimeToLiveSpecification: Match.absent(),
  });
  const environment = { ANALYTICS_DAILY_KEY_TABLE: { Ref: tableId }, ANALYTICS_DAILY_KEY_RECORD_ID: "current" };
  const expiryProperties = {
    Role: stack.resolve(dailyKeyExpiry.role?.roleArn),
    Environment: { Variables: Match.exact(environment) },
    VpcConfig: Match.absent(),
  };
  template.hasResourceProperties("AWS::Lambda::Function", expiryProperties);
  template.hasResourceProperties("AWS::Lambda::Function", {
    Role: stack.resolve(collector.role?.roleArn),
    Environment: { Variables: environment },
  });

  const policy = (fn: lambda.DockerImageFunction) => {
    assert.ok(fn.role);
    const [resource] = Object.values(template.findResources("AWS::IAM::Policy", {
      Properties: { Roles: [stack.resolve(fn.role.roleName)] },
    }));
    assert.ok(resource);
    return resource.Properties.PolicyDocument.Statement as { Action: string | string[] }[];
  };
  const expiryPolicy = policy(dailyKeyExpiry);
  const nonLog = (statement: { Action: string | string[] }): boolean => ![statement.Action].flat().every((action) =>
    action === "logs:CreateLogStream" || action === "logs:PutLogEvents");
  const dynamo = (statement: { Action: string | string[] }): boolean => [statement.Action].flat().some((action) =>
    action.startsWith("dynamodb:"));
  const grant = {
    Effect: "Allow",
    Resource: { "Fn::GetAtt": [tableId, "Arn"] },
    Condition: {
      "ForAllValues:StringEquals": { "dynamodb:LeadingKeys": ["current"] },
      Null: { "dynamodb:LeadingKeys": "false" },
      StringEqualsIfExists: { "dynamodb:ReturnValues": "NONE" },
    },
  };
  assert.deepEqual(expiryPolicy.filter(nonLog), [{ ...grant, Action: "dynamodb:UpdateItem" }]);
  assert.deepEqual(policy(collector).filter(dynamo), [{ ...grant, Action: ["dynamodb:GetItem", "dynamodb:UpdateItem"] }]);
  assert.ok(dailyKeyExpiry.role && dailyKeyExpiry.role !== collector.role && dailyKeyExpiry.role !== retention.role);
  for (const fn of [functions.writer, retention, functions.coverage]) {
    assert.ok(!policy(fn).some(dynamo));
  }
  const [ruleId] = Object.keys(template.findResources("AWS::Events::Rule", {
    Properties: {
      State: "ENABLED", ScheduleExpression: "rate(5 minutes)",
      Targets: [Match.objectLike({ Arn: stack.resolve(dailyKeyExpiry.functionArn), Input: "{}" })],
    },
  }));
  assert.ok(ruleId);
  template.hasResourceProperties("AWS::Lambda::Permission", {
    FunctionName: stack.resolve(dailyKeyExpiry.functionArn), Principal: "events.amazonaws.com",
    SourceArn: { "Fn::GetAtt": [ruleId, "Arn"] },
  });
  template.hasResourceProperties("AWS::CloudWatch::Alarm", {
    Namespace: "AWS/Lambda", MetricName: "Errors", Threshold: 1, AlarmActions: Match.anyValue(),
    Dimensions: [{ Name: "FunctionName", Value: stack.resolve(dailyKeyExpiry.functionName) }],
  });
  template.hasResourceProperties("AWS::CloudWatch::Alarm", {
    Namespace: "ExpenseBudgetTracker/WebsiteAnalytics", MetricName: "DailyKeyExpiryRuns",
    TreatMissingData: "breaching", AlarmActions: Match.anyValue(),
  });

  const asset = t.mock.method(lambda.DockerImageCode, "fromImageAsset", () => undefined);
  lambdaImageCode(backend)("website-analytics-daily-key-expiry");
  assert.equal(asset.mock.callCount(), 1);
  const [, options] = asset.mock.calls[0]?.arguments ?? [];
  assert.equal(options?.buildArgs?.FUNCTION, "website-analytics-collector");
  assert.equal(options?.buildArgs?.SENTRY_RELEASE, release);
  assert.deepEqual(options?.cmd, ["index.dailyKeyExpiryHandler"]);
});

test("collector activation requires separately enabled retention and disjoint modes", () => {
  const { template } = fixture({ websiteAnalyticsEnabled: "true", websiteAnalyticsRetentionEnabled: "true" });
  template.hasResourceProperties("AWS::Events::Rule", { State: "ENABLED" });
  template.hasResourceProperties("AWS::Lambda::Function", {
    Environment: { Variables: { ANALYTICS_ENABLED: "true" } },
  });
  const [acl] = Object.values(template.findResources("AWS::WAFv2::WebACL"));
  assert.ok(acl);
  const [, , zoneProof, , rate] = acl.Properties.Rules;
  assert.equal(zoneProof.Name, "analytics-unverified-zone");
  assert.ok(zoneProof.Priority < rate.Priority);
  const proofMatch = zoneProof.Statement.NotStatement.Statement.ByteMatchStatement;
  assert.deepEqual(proofMatch.FieldToMatch, { SingleHeader: { Name: "x-nentaf-analytics-origin" } });
  assert.equal(proofMatch.PositionalConstraint, "EXACTLY");
  assert.match(proofMatch.SearchString, /^\{\{resolve:secretsmanager:expense-tracker\/website-analytics-edge-proof:/u);
  assert.throws(() => fixture({ websiteAnalyticsEnabled: "true" }), /requires retention/u);
  assert.throws(() => fixture({ websiteAnalyticsConsentExemptCountries: "ZZ" }), /ISO 3166-1/u);
  assert.throws(() => fixture({ websiteAnalyticsDailyHashCountries: "US, GB", websiteAnalyticsAggregateCountries: "GB" }), /disjoint/u);
});

test("CDK passes the selected Flashcards policy to the collector and rejects incompatible settings", () => {
  const { template } = fixture({ websiteAnalyticsVisitorPolicy: "flashcards" });
  template.hasResourceProperties("AWS::Lambda::Function", {
    Environment: { Variables: { ANALYTICS_VISITOR_POLICY: "flashcards", ANALYTICS_ENABLED: "false" } },
  });
  assert.throws(() => fixture({ websiteAnalyticsVisitorPolicy: false }), /websiteAnalyticsVisitorPolicy must be a string/u);
  assert.throws(() => fixture({ websiteAnalyticsVisitorPolicy: "unknown" }), /must be configured or flashcards/u);
  for (const key of ["websiteAnalyticsConsentExemptCountries", "websiteAnalyticsDailyHashCountries", "websiteAnalyticsAggregateCountries"]) {
    assert.throws(() => fixture({ websiteAnalyticsVisitorPolicy: "flashcards", [key]: "US" }), /requires empty country allowlists/u);
  }
});

test("the local context rejects invalid policy and allowlist types before dropping falsy settings", () => {
  const app = new cdk.App();
  for (const key of [
    "websiteAnalyticsVisitorPolicy",
    "websiteAnalyticsConsentExemptCountries",
    "websiteAnalyticsDailyHashCountries",
    "websiteAnalyticsAggregateCountries",
  ]) {
    for (const invalid of [false, 0, null]) {
      const context = JSON.stringify({ [key]: invalid });
      assert.throws(() => applyLocalContext(app, context), { message: `CDK context ${key} must be a string` });
    }
  }
  applyLocalContext(app, '{"websiteAnalyticsVisitorPolicy":"flashcards"}');
  assert.equal(readWebsiteAnalyticsSettings(app).visitorPolicy, "flashcards");
});
