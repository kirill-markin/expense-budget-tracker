import * as cdk from "aws-cdk-lib";
import * as apigw from "aws-cdk-lib/aws-apigateway";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as waf from "aws-cdk-lib/aws-wafv2";
import { Construct } from "constructs";
import { EDGE_PROOF_HEADER } from "@expense-budget-tracker/agent-shared/website-analytics-policy";
import { EDGE_SECRET_NAME } from "./website-analytics";

export const WEBSITE_ANALYTICS_API_DOMAIN = "api.nentaf.com";
const WEBSITE_ORIGIN = "https://nentaf.com";

const visibility = (metricName: string): waf.CfnWebACL.VisibilityConfigProperty => ({
  metricName,
  cloudWatchMetricsEnabled: true,
  sampledRequestsEnabled: false,
});

const textTransformations: waf.CfnWebACL.TextTransformationProperty[] = [{ priority: 0, type: "NONE" }];

export function websiteAnalyticsGateway(
  scope: Construct,
  domain: apigw.DomainName,
  loggingAccount: apigw.CfnAccount,
  collector: lambda.IFunction,
  edgeCidrs: Readonly<{ v4: string[]; v6: string[] }>,
  enabled: boolean,
): logs.ILogGroup {
  const stack = cdk.Stack.of(scope);
  const accessLog = new logs.LogGroup(scope, "AccessLog", {
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });
  const stageName = "analytics";
  const api = new apigw.RestApi(scope, "RestApi", {
    restApiName: "expense-tracker-website-analytics",
    endpointTypes: [apigw.EndpointType.REGIONAL],
    disableExecuteApiEndpoint: true,
    cloudWatchRole: false,
    deployOptions: {
      stageName,
      cacheClusterEnabled: false,
      tracingEnabled: false,
      accessLogDestination: new apigw.LogGroupLogDestination(accessLog),
      accessLogFormat: apigw.AccessLogFormat.custom(JSON.stringify({
        requestId: apigw.AccessLogField.contextExtendedRequestId(),
        method: apigw.AccessLogField.contextHttpMethod(),
        route: apigw.AccessLogField.contextResourcePath(),
        status: apigw.AccessLogField.contextStatus(),
        latency: apigw.AccessLogField.contextIntegrationLatency(),
      })),
    },
  });
  const integration = new apigw.Integration({
    type: apigw.IntegrationType.AWS_PROXY,
    integrationHttpMethod: "POST",
    uri: `arn:${cdk.Aws.PARTITION}:apigateway:${cdk.Aws.REGION}:lambda:path/2015-03-31/functions/${collector.functionArn}/invocations`,
    options: { timeout: cdk.Duration.seconds(10) },
  });
  const visitor = api.root.addResource("visitor");
  const events = api.root.addResource("events");
  for (const [resource, methods] of [
    [visitor, ["GET", "POST", "OPTIONS"]],
    [events, ["POST", "OPTIONS"]],
  ] as const) {
    for (const verb of methods) {
      const method = resource.addMethod(verb, integration, {
        authorizationType: apigw.AuthorizationType.NONE,
        apiKeyRequired: false,
      });
      const permission = new lambda.CfnPermission(method, "InvokeCollector", {
        action: "lambda:InvokeFunction",
        functionName: collector.functionArn,
        principal: "apigateway.amazonaws.com",
        sourceArn: api.arnForExecuteApi(verb, resource.path, stageName),
      });
      (method.node.defaultChild as apigw.CfnMethod).addResourceDependency(permission);
    }
  }
  // The wildcard sets the stage default. Individual method settings retain the privacy settings.
  const stage = api.deploymentStage.node.defaultChild as apigw.CfnStage;
  stage.addDependency(loggingAccount);
  stage.methodSettings = [
    { resourcePath: "/*", httpMethod: "*", throttlingRateLimit: 12, throttlingBurstLimit: 20 },
    { resourcePath: "/~1visitor", httpMethod: "GET", throttlingRateLimit: 8, throttlingBurstLimit: 12 },
    { resourcePath: "/~1visitor", httpMethod: "POST", throttlingRateLimit: 4, throttlingBurstLimit: 8 },
    { resourcePath: "/~1visitor", httpMethod: "OPTIONS", throttlingRateLimit: 6, throttlingBurstLimit: 10 },
    { resourcePath: "/~1events", httpMethod: "POST", throttlingRateLimit: 2, throttlingBurstLimit: 8 },
    { resourcePath: "/~1events", httpMethod: "OPTIONS", throttlingRateLimit: 6, throttlingBurstLimit: 10 },
  ].map((setting) => ({ ...setting, cachingEnabled: false, dataTraceEnabled: false, loggingLevel: "OFF", metricsEnabled: true }));
  for (const [id, type] of [["ClientError", apigw.ResponseType.DEFAULT_4XX], ["ServerError", apigw.ResponseType.DEFAULT_5XX]] as const) {
    api.addGatewayResponse(id, { type, responseHeaders: { "Cache-Control": "'no-store'" } });
  }

  const v4 = new waf.CfnIPSet(scope, "CloudflareV4", { addresses: edgeCidrs.v4, ipAddressVersion: "IPV4", scope: "REGIONAL" });
  const v6 = new waf.CfnIPSet(scope, "CloudflareV6", { addresses: edgeCidrs.v6, ipAddressVersion: "IPV6", scope: "REGIONAL" });
  const cloudflare: waf.CfnWebACL.StatementProperty = {
    orStatement: { statements: [v4, v6].map((set) => ({ ipSetReferenceStatement: { arn: set.attrArn } })) },
  };
  const block = (
    name: string, priority: number, responseCode: number, statement: waf.CfnWebACL.StatementProperty,
  ): waf.CfnWebACL.RuleProperty => ({
    name, priority, statement, visibilityConfig: visibility(name),
    action: { block: { customResponse: { responseCode, responseHeaders: [{ name: "Cache-Control", value: "no-store" }] } } },
  });
  const blockUnexpectedHeader = (
    name: string, priority: number, header: string, expected: string,
  ): waf.CfnWebACL.RuleProperty => block(name, priority, 403, { notStatement: { statement: {
    byteMatchStatement: {
      fieldToMatch: { singleHeader: { Name: header } },
      positionalConstraint: "EXACTLY", searchString: expected, textTransformations,
    },
  } } });
  const acl = new waf.CfnWebACL(scope, "WebAcl", {
    scope: "REGIONAL",
    defaultAction: { allow: {} },
    visibilityConfig: visibility("website-analytics"),
    rules: [
      block("analytics-non-cloudflare-peer", 0, 403, { notStatement: { statement: cloudflare } }),
      blockUnexpectedHeader("analytics-unexpected-origin", 1, "origin", WEBSITE_ORIGIN),
      // Resolve only at deployment. The dormant stack can deploy before the edge proof exists.
      ...(enabled ? [blockUnexpectedHeader("analytics-unverified-zone", 2, EDGE_PROOF_HEADER,
        cdk.SecretValue.secretsManager(EDGE_SECRET_NAME).unsafeUnwrap())] : []),
      block("analytics-oversize-body", 3, 413, { sizeConstraintStatement: {
        fieldToMatch: { body: { oversizeHandling: "MATCH" } },
        comparisonOperator: "GT", size: 2048, textTransformations,
      } }),
      block("analytics-global-rate", 4, 429, { rateBasedStatement: {
        aggregateKeyType: "CONSTANT", evaluationWindowSec: 60, limit: 900, scopeDownStatement: cloudflare,
      } }),
    ],
  });
  const association = new waf.CfnWebACLAssociation(scope, "WebAclAssociation", {
    webAclArn: acl.attrArn,
    resourceArn: stack.formatArn({
      service: "apigateway", account: "", resource: "/restapis",
      resourceName: `${api.restApiId}/stages/${stageName}`,
    }),
  });
  association.node.addDependency(api.deploymentStage);
  domain.addBasePathMapping(api, { basePath: "analytics", stage: api.deploymentStage }).node.addDependency(association);

  new cdk.CfnOutput(stack, "WebsiteAnalyticsApiId", { value: api.restApiId });
  new cdk.CfnOutput(stack, "WebsiteAnalyticsStage", { value: stageName });
  new cdk.CfnOutput(stack, "WebsiteAnalyticsWebAclArn", { value: acl.attrArn });
  new cdk.CfnOutput(stack, "WebsiteAnalyticsUrl", { value: `https://${WEBSITE_ANALYTICS_API_DOMAIN}/analytics` });
  return accessLog;
}
