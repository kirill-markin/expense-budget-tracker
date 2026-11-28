import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as wafv2 from "aws-cdk-lib/aws-wafv2";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import { Construct } from "constructs";
import type { BrowserServices } from "./compute";
import type { BrowserDomains, NentafDomains } from "./nentaf-domains";
import {
  CHAT_SANDBOX_SQL_AUTHORIZATION_SCHEME,
  CHAT_SANDBOX_SQL_ROUTE_PATH,
  MAX_OAUTH_AUTHORIZE_QUERY_BYTES,
  MAX_OAUTH_LOGIN_QUERY_BYTES,
} from "@expense-budget-tracker/agent-shared";

export interface IngressProps {
  vpc: ec2.Vpc;
  albSg: ec2.SecurityGroup;
  certificate: acm.ICertificate;
  webService: ecs.FargateService;
  authService: ecs.FargateService;
  adminService: ecs.FargateService;
  baseDomain: string;
  appDomain: string;
  authDomain: string;
  adminDomain: string;
  originSharedSecret: string;
  nentaf?: NentafDomains & BrowserServices;
}

export interface IngressResult {
  alb: elbv2.ApplicationLoadBalancer;
  accessLogsBucket: s3.Bucket;
  webTargetGroup: elbv2.ApplicationTargetGroup;
  nentafTargetGroups: ReadonlyArray<NentafTargetGroup>;
  webAclName: string;
}

export type NentafTargetGroup = Readonly<{
  id: "Web" | "Auth" | "Admin";
  group: elbv2.ApplicationTargetGroup;
}>;

type ByteMatchPositionalConstraint = "EXACTLY" | "STARTS_WITH";

// AWS WAF's smallest native rate envelope is 10 requests over 60 seconds.
const DYNAMIC_CLIENT_REGISTRATION_RATE_LIMIT = 10;
const DYNAMIC_CLIENT_REGISTRATION_EVALUATION_WINDOW_SECONDS = 60;
const OAUTH_TOKEN_EXCHANGE_RATE_LIMIT = 60;
const OAUTH_TOKEN_EXCHANGE_EVALUATION_WINDOW_SECONDS = 60;

// Injected by a Transform Rule in our own Cloudflare zone. AWS WAF singleHeader
// names must be lowercase. Requests reaching the ALB through any other Cloudflare
// zone cannot carry it, so they are rejected once the secret is configured.
const ORIGIN_SHARED_SECRET_HEADER = "x-origin-auth";
// Priorities 0-11 are taken and AWS WAF priorities are non-negative integers, so the
// lowest free slot is after the rate-based rules. Evaluation order is irrelevant for
// this rule because the rate limiters scope themselves down to requests carrying the
// same secret, so a foreign-zone request is never aggregated before it is blocked.
const ORIGIN_SHARED_SECRET_RULE_PRIORITY = 12;

const noneTextTransformation = (): wafv2.CfnWebACL.TextTransformationProperty => ({
  priority: 0,
  type: "NONE",
});

const lowercaseTextTransformation = (): wafv2.CfnWebACL.TextTransformationProperty => ({
  priority: 0,
  type: "LOWERCASE",
});

const byteMatchStatement = (
  fieldToMatch: wafv2.CfnWebACL.FieldToMatchProperty,
  positionalConstraint: ByteMatchPositionalConstraint,
  searchString: string,
  textTransformation: wafv2.CfnWebACL.TextTransformationProperty,
): wafv2.CfnWebACL.StatementProperty => ({
  byteMatchStatement: {
    fieldToMatch,
    positionalConstraint,
    searchString,
    textTransformations: [textTransformation],
  },
});

const methodIs = (method: string): wafv2.CfnWebACL.StatementProperty =>
  byteMatchStatement({ method: {} }, "EXACTLY", method, noneTextTransformation());

const uriPathIs = (path: string): wafv2.CfnWebACL.StatementProperty =>
  byteMatchStatement({ uriPath: {} }, "EXACTLY", path, noneTextTransformation());

const uriPathStartsWith = (pathPrefix: string): wafv2.CfnWebACL.StatementProperty =>
  byteMatchStatement({ uriPath: {} }, "STARTS_WITH", pathPrefix, noneTextTransformation());

const singleHeaderField = (headerName: string): wafv2.CfnWebACL.FieldToMatchProperty => ({
  singleHeader: { Name: headerName },
});

const headerIs = (
  headerName: string,
  headerValue: string,
): wafv2.CfnWebACL.StatementProperty =>
  byteMatchStatement(
    singleHeaderField(headerName),
    "EXACTLY",
    headerValue.toLowerCase(),
    lowercaseTextTransformation(),
  );

const headerStartsWith = (
  headerName: string,
  headerPrefix: string,
): wafv2.CfnWebACL.StatementProperty =>
  byteMatchStatement(
    singleHeaderField(headerName),
    "STARTS_WITH",
    headerPrefix.toLowerCase(),
    lowercaseTextTransformation(),
  );

const hasLabel = (label: string): wafv2.CfnWebACL.StatementProperty => ({
  labelMatchStatement: {
    scope: "LABEL",
    key: label,
  },
});

const querySizeAtMost = (maxBytes: number): wafv2.CfnWebACL.StatementProperty => ({
  sizeConstraintStatement: {
    comparisonOperator: "LE",
    fieldToMatch: { queryString: {} },
    size: maxBytes,
    textTransformations: [noneTextTransformation()],
  },
});

const andStatement = (
  statements: ReadonlyArray<wafv2.CfnWebACL.StatementProperty>,
): wafv2.CfnWebACL.StatementProperty => ({
  andStatement: {
    statements: [...statements],
  },
});

const orStatement = (
  statements: ReadonlyArray<wafv2.CfnWebACL.StatementProperty>,
): wafv2.CfnWebACL.StatementProperty => ({
  orStatement: {
    statements: [...statements],
  },
});

const notStatement = (
  statement: wafv2.CfnWebACL.StatementProperty,
): wafv2.CfnWebACL.StatementProperty => ({
  notStatement: {
    statement,
  },
});

const blockLabeledRequestUnless = (
  name: string,
  priority: number,
  label: string,
  allowedRequest: wafv2.CfnWebACL.StatementProperty,
  metricName: string,
): wafv2.CfnWebACL.RuleProperty => ({
  name,
  priority,
  action: { block: {} },
  statement: andStatement([
    hasLabel(label),
    notStatement(allowedRequest),
  ]),
  visibilityConfig: {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName,
  },
});

const blockLabeledRequestWithinUnless = (
  name: string,
  priority: number,
  label: string,
  requestScope: wafv2.CfnWebACL.StatementProperty,
  allowedRequest: wafv2.CfnWebACL.StatementProperty,
  metricName: string,
): wafv2.CfnWebACL.RuleProperty => ({
  name,
  priority,
  action: { block: {} },
  statement: andStatement([
    hasLabel(label),
    notStatement(allowedRequest),
    requestScope,
  ]),
  visibilityConfig: {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName,
  },
});

const originSharedSecretMatches = (
  originSharedSecret: string,
): wafv2.CfnWebACL.StatementProperty =>
  byteMatchStatement(
    singleHeaderField(ORIGIN_SHARED_SECRET_HEADER),
    "EXACTLY",
    originSharedSecret,
    noneTextTransformation(),
  );

// Blocks every request whose origin secret header is absent or different.
// A missing header does not match the byte comparison, so the negation matches.
const blockRequestsWithoutOriginSharedSecret = (
  originSharedSecret: string,
): wafv2.CfnWebACL.RuleProperty => ({
  name: "BlockRequestsWithoutOriginSharedSecret",
  priority: ORIGIN_SHARED_SECRET_RULE_PRIORITY,
  action: { block: {} },
  statement: notStatement(originSharedSecretMatches(originSharedSecret)),
  visibilityConfig: {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName: "expense-tracker-origin-secret-block",
  },
});

const postRequestToApp = (
  appDomain: string,
  path: string,
  contentTypePrefix: string,
): wafv2.CfnWebACL.StatementProperty =>
  andStatement([
    methodIs("POST"),
    uriPathIs(path),
    headerIs("host", appDomain),
    headerIs("origin", `https://${appDomain}`),
    headerStartsWith("content-type", contentTypePrefix),
  ]);

// No origin check: the chat sandbox is a server-side client, which sends no
// Origin header. Its bridge capability scheme stands in for one.
const chatSandboxSqlRequest = (appDomain: string): wafv2.CfnWebACL.StatementProperty =>
  andStatement([
    methodIs("POST"),
    uriPathIs(CHAT_SANDBOX_SQL_ROUTE_PATH),
    headerIs("host", appDomain),
    headerStartsWith("content-type", "application/json"),
    headerStartsWith("authorization", CHAT_SANDBOX_SQL_AUTHORIZATION_SCHEME),
  ]);

// No origin check: native OAuth clients post to the auth host without a browser.
const postRequestToAuth = (
  authDomain: string,
  path: string,
  contentTypePrefix: string,
): wafv2.CfnWebACL.StatementProperty =>
  andStatement([
    headerIs("host", authDomain),
    methodIs("POST"),
    uriPathIs(path),
    headerStartsWith("content-type", contentTypePrefix),
  ]);

export const buildIngressWafRules = (
  appDomain: string,
  authDomain: string,
  originSharedSecret: string,
  nentaf?: Pick<BrowserDomains, "appDomain" | "authDomain">,
): ReadonlyArray<wafv2.CfnWebACL.RuleProperty> => {
  // A blank or whitespace-only context value means "not configured": it must leave
  // the web ACL untouched instead of producing a live rule matching a literal that
  // Cloudflare never sends. Padding around a real secret is stripped for the same
  // reason, so the rule always matches exactly what the Transform Rule injects.
  const sharedSecret = originSharedSecret.trim();

  // Rate-based rules aggregate every request they evaluate, and a terminating action
  // in a later rule does not un-count it. A request that did not come through our
  // Cloudflare zone therefore must never enter a CF-Connecting-IP rate-limit scope,
  // or a forged CF-Connecting-IP can still exhaust a victim IP's budget before the
  // origin-secret rule blocks it. Requiring the secret inside every scope-down keeps
  // the rate limits keyed on IPs we actually trust, without renumbering any rule.
  const fromTrustedZone: ReadonlyArray<wafv2.CfnWebACL.StatementProperty> =
    sharedSecret === "" ? [] : [originSharedSecretMatches(sharedSecret)];

  const appDomains = nentaf === undefined ? [appDomain] : [appDomain, nentaf.appDomain];
  const authDomains = nentaf === undefined ? [authDomain] : [authDomain, nentaf.authDomain];
  const onAuthHost = nentaf === undefined
    ? headerIs("host", authDomain)
    : orStatement(authDomains.map((host) => headerIs("host", host)));
  const transcriptionRequest = (host: string): wafv2.CfnWebACL.StatementProperty =>
    postRequestToApp(host, "/api/chat/transcriptions", "multipart/form-data");
  const chatTranscriptionUploadRequest = nentaf === undefined
    ? transcriptionRequest(appDomain)
    : orStatement(appDomains.map(transcriptionRequest));
  const allowedLargeBodyRequest = orStatement(appDomains.flatMap((host) => [
    postRequestToApp(host, "/api/chat", "application/json"),
    postRequestToApp(host, "/api/chat/new", "application/json"),
    transcriptionRequest(host),
    chatSandboxSqlRequest(host),
  ]));
  // The only routes that accept a request body. Everything else on the ALB, such as
  // page URLs, the base-domain redirect, or a bare ALB hostname, is a probe target.
  const bodyAcceptingRouteRequest = orStatement([
    ...appDomains.map((host) => andStatement([headerIs("host", host), uriPathStartsWith("/api/")])),
    ...authDomains.map((host) => headerIs("host", host)),
  ]);
  // A registered loopback redirect URI is echoed by the consent form and the
  // authorization-code exchange, so those form posts share the registration exception.
  const oauthRedirectUriBodyRequest = orStatement(authDomains.flatMap((host) => [
    postRequestToAuth(host, "/oauth/register", "application/json"),
    postRequestToAuth(host, "/oauth/authorize", "application/x-www-form-urlencoded"),
    postRequestToAuth(host, "/oauth/token", "application/x-www-form-urlencoded"),
  ]));
  const boundedOAuthQueryRequest = orStatement(authDomains.flatMap((host) => [
    andStatement([
      methodIs("GET"),
      headerIs("host", host),
      uriPathIs("/oauth/authorize"),
      querySizeAtMost(MAX_OAUTH_AUTHORIZE_QUERY_BYTES),
    ]),
    andStatement([
      methodIs("GET"),
      headerIs("host", host),
      uriPathIs("/login"),
      querySizeAtMost(MAX_OAUTH_LOGIN_QUERY_BYTES),
    ]),
  ]));

  const rules: ReadonlyArray<wafv2.CfnWebACL.RuleProperty> = [
    {
      name: "AWSManagedCommonRules",
      priority: 0,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: {
          vendorName: "AWS",
          name: "AWSManagedRulesCommonRuleSet",
          ruleActionOverrides: [
            {
              name: "CrossSiteScripting_BODY",
              actionToUse: { count: {} },
            },
            // SizeRestrictions_BODY blocks requests with body > 8 KB.
            // Large app payloads are re-blocked below except for explicit upload routes.
            {
              name: "SizeRestrictions_BODY",
              actionToUse: { count: {} },
            },
            // OAuth authorization queries can exceed the managed 2 KiB threshold.
            // Exact bounded auth routes are allowed and all other matches are re-blocked.
            {
              name: "SizeRestrictions_QUERYSTRING",
              actionToUse: { count: {} },
            },
            // Native OAuth clients legitimately register loopback redirect URIs and
            // carry them through the whole authorization-code flow.
            // Exact auth-host OAuth requests are allowed and all other matches are re-blocked.
            {
              name: "EC2MetaDataSSRF_BODY",
              actionToUse: { count: {} },
            },
            {
              name: "GenericRFI_BODY",
              actionToUse: { count: {} },
            },
            {
              name: "EC2MetaDataSSRF_QUERYARGUMENTS",
              actionToUse: { count: {} },
            },
            {
              name: "GenericRFI_QUERYARGUMENTS",
              actionToUse: { count: {} },
            },
          ],
        },
      },
      visibilityConfig: {
        sampledRequestsEnabled: true,
        cloudWatchMetricsEnabled: true,
        metricName: "expense-tracker-common-rules",
      },
    },
    blockLabeledRequestUnless(
      "BlockUnexpectedXssBodyMatches",
      1,
      "awswaf:managed:aws:core-rule-set:CrossSiteScripting_Body",
      chatTranscriptionUploadRequest,
      "expense-tracker-xss-body-reblock",
    ),
    // Its metric is alarmed, so it covers only requests to body-accepting routes.
    blockLabeledRequestWithinUnless(
      "BlockUnexpectedBodySizeMatches",
      2,
      "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body",
      bodyAcceptingRouteRequest,
      allowedLargeBodyRequest,
      "expense-tracker-size-body-reblock",
    ),
    // Blocks the remaining large-body matches, all probes, under an unalarmed metric.
    blockLabeledRequestUnless(
      "BlockUnexpectedProbeBodySizeMatches",
      3,
      "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body",
      allowedLargeBodyRequest,
      "expense-tracker-size-body-probe-reblock",
    ),
    blockLabeledRequestUnless(
      "BlockUnexpectedQuerySizeMatches",
      4,
      "awswaf:managed:aws:core-rule-set:SizeRestrictions_QueryString",
      boundedOAuthQueryRequest,
      "expense-tracker-size-query-reblock",
    ),
    blockLabeledRequestUnless(
      "BlockUnexpectedEc2MetadataSsrfBodyMatches",
      5,
      "awswaf:managed:aws:core-rule-set:EC2MetaDataSSRF_Body",
      oauthRedirectUriBodyRequest,
      "expense-tracker-ec2-metadata-ssrf-body-reblock",
    ),
    blockLabeledRequestUnless(
      "BlockUnexpectedGenericRfiBodyMatches",
      6,
      "awswaf:managed:aws:core-rule-set:GenericRFI_Body",
      oauthRedirectUriBodyRequest,
      "expense-tracker-generic-rfi-body-reblock",
    ),
    blockLabeledRequestUnless(
      "BlockUnexpectedEc2MetadataSsrfQueryMatches",
      7,
      "awswaf:managed:aws:core-rule-set:EC2MetaDataSSRF_QueryArguments",
      boundedOAuthQueryRequest,
      "expense-tracker-ec2-metadata-ssrf-query-reblock",
    ),
    blockLabeledRequestUnless(
      "BlockUnexpectedGenericRfiQueryMatches",
      8,
      "awswaf:managed:aws:core-rule-set:GenericRFI_QueryArguments",
      boundedOAuthQueryRequest,
      "expense-tracker-generic-rfi-query-reblock",
    ),
    {
      name: "AWSManagedKnownBadInputs",
      priority: 9,
      overrideAction: { none: {} },
      statement: {
        managedRuleGroupStatement: {
          vendorName: "AWS",
          name: "AWSManagedRulesKnownBadInputsRuleSet",
        },
      },
      visibilityConfig: {
        sampledRequestsEnabled: true,
        cloudWatchMetricsEnabled: true,
        metricName: "expense-tracker-bad-inputs",
      },
    },
    {
      name: "RateLimitDynamicClientRegistration",
      priority: 10,
      action: { block: {} },
      statement: {
        rateBasedStatement: {
          aggregateKeyType: "FORWARDED_IP",
          evaluationWindowSec: DYNAMIC_CLIENT_REGISTRATION_EVALUATION_WINDOW_SECONDS,
          forwardedIpConfig: {
            headerName: "CF-Connecting-IP",
            fallbackBehavior: "MATCH",
          },
          limit: DYNAMIC_CLIENT_REGISTRATION_RATE_LIMIT,
          scopeDownStatement: andStatement([
            onAuthHost,
            methodIs("POST"),
            uriPathIs("/oauth/register"),
            ...fromTrustedZone,
          ]),
        },
      },
      visibilityConfig: {
        sampledRequestsEnabled: true,
        cloudWatchMetricsEnabled: true,
        metricName: "expense-tracker-dcr-rate-limit",
      },
    },
    {
      name: "RateLimitOAuthTokenExchanges",
      priority: 11,
      action: { block: {} },
      statement: {
        rateBasedStatement: {
          aggregateKeyType: "FORWARDED_IP",
          evaluationWindowSec: OAUTH_TOKEN_EXCHANGE_EVALUATION_WINDOW_SECONDS,
          forwardedIpConfig: {
            headerName: "CF-Connecting-IP",
            fallbackBehavior: "MATCH",
          },
          limit: OAUTH_TOKEN_EXCHANGE_RATE_LIMIT,
          scopeDownStatement: andStatement([
            onAuthHost,
            methodIs("POST"),
            uriPathIs("/oauth/token"),
            ...fromTrustedZone,
          ]),
        },
      },
      visibilityConfig: {
        sampledRequestsEnabled: true,
        cloudWatchMetricsEnabled: true,
        metricName: "expense-tracker-oauth-token-rate-limit",
      },
    },
  ];

  if (sharedSecret === "") {
    return rules;
  }

  return [...rules, blockRequestsWithoutOriginSharedSecret(sharedSecret)];
};

export function ingress(scope: Construct, props: IngressProps): IngressResult {
  // --- ALB ---
  const alb = new elbv2.ApplicationLoadBalancer(scope, "Alb", {
    vpc: props.vpc,
    internetFacing: true,
    securityGroup: props.albSg,
  });
  alb.setAttribute("idle_timeout.timeout_seconds", "600");

  // S3 bucket for ALB access logs
  const accessLogsBucket = new s3.Bucket(scope, "AlbAccessLogs", {
    bucketName: `expense-tracker-alb-logs-${cdk.Aws.ACCOUNT_ID}`,
    lifecycleRules: [{ expiration: cdk.Duration.days(90) }],
    removalPolicy: cdk.RemovalPolicy.RETAIN,
    enforceSSL: true,
  });
  alb.logAccessLogs(accessLogsBucket);

  const webTargetGroup = new elbv2.ApplicationTargetGroup(scope, "WebTg", {
    vpc: props.vpc,
    port: 8080,
    protocol: elbv2.ApplicationProtocol.HTTP,
    targetType: elbv2.TargetType.IP,
    healthCheck: {
      path: "/api/live",
      interval: cdk.Duration.seconds(30),
    },
  });
  props.webService.attachToApplicationTargetGroup(webTargetGroup);

  // ALB listeners: HTTPS forwards to app, HTTP → HTTPS redirect.
  // open: false on every listener. The CDK default (open: true) adds an anyIpv4
  // ingress rule for the listener port to the ALB security group, which reopens the
  // load balancer to the whole internet next to the Cloudflare-only rules built in
  // networking.ts. Bypassing Cloudflare that way defeats every Cloudflare-side
  // control and the WAF rate limits keyed on CF-Connecting-IP.
  const httpsListener = alb.addListener("HttpsListener", {
    port: 443,
    open: false,
    certificates: [props.certificate],
    defaultAction: elbv2.ListenerAction.forward([webTargetGroup]),
  });

  // Auth service target group (port 8081)
  const authTargetGroup = new elbv2.ApplicationTargetGroup(scope, "AuthTg", {
    vpc: props.vpc,
    port: 8081,
    protocol: elbv2.ApplicationProtocol.HTTP,
    targetType: elbv2.TargetType.IP,
    healthCheck: {
      path: "/health",
      interval: cdk.Duration.seconds(30),
    },
  });
  props.authService.attachToApplicationTargetGroup(authTargetGroup);

  // auth.* → forward to auth service
  httpsListener.addAction("AuthRoute", {
    priority: 10,
    conditions: [elbv2.ListenerCondition.hostHeaders([props.authDomain])],
    action: elbv2.ListenerAction.forward([authTargetGroup]),
  });

  // Admin service target group (port 8080, already open from the ALB on ecsSg)
  const adminTargetGroup = new elbv2.ApplicationTargetGroup(scope, "AdminTg", {
    vpc: props.vpc,
    port: 8080,
    protocol: elbv2.ApplicationProtocol.HTTP,
    targetType: elbv2.TargetType.IP,
    healthCheck: {
      path: "/health",
      interval: cdk.Duration.seconds(30),
    },
  });
  props.adminService.attachToApplicationTargetGroup(adminTargetGroup);

  // admin.* → forward to admin service
  httpsListener.addAction("AdminRoute", {
    priority: 15,
    conditions: [elbv2.ListenerCondition.hostHeaders([props.adminDomain])],
    action: elbv2.ListenerAction.forward([adminTargetGroup]),
  });

  // Base domain → redirect to app subdomain (no container needed).
  // To serve your own site on the root domain, point its DNS elsewhere
  // and this rule becomes irrelevant.
  httpsListener.addAction("SiteRoute", {
    priority: 20,
    conditions: [elbv2.ListenerCondition.hostHeaders([props.baseDomain])],
    action: elbv2.ListenerAction.redirect({
      host: props.appDomain,
      permanent: false,
    }),
  });

  const nentafTargetGroups: NentafTargetGroup[] = [];
  if (props.nentaf !== undefined) {
    const nentaf = props.nentaf;
    const certificate = acm.Certificate.fromCertificateArn(scope, "NentafCertificate", nentaf.certificateArn);
    httpsListener.addCertificates("NentafSniCertificate", [certificate]);
    const routes = [
      { id: "Web", host: nentaf.appDomain, service: nentaf.webService, port: 8080, path: "/api/live", priority: 11 },
      { id: "Auth", host: nentaf.authDomain, service: nentaf.authService, port: 8081, path: "/health", priority: 12 },
      { id: "Admin", host: nentaf.adminDomain, service: nentaf.adminService, port: 8080, path: "/health", priority: 16 },
    ] as const;
    for (const route of routes) {
      const targetGroup = new elbv2.ApplicationTargetGroup(scope, `Nentaf${route.id}Tg`, {
        vpc: props.vpc,
        port: route.port,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targetType: elbv2.TargetType.IP,
        healthCheck: { path: route.path, interval: cdk.Duration.seconds(30) },
      });
      nentafTargetGroups.push({ id: route.id, group: targetGroup });
      route.service.attachToApplicationTargetGroup(targetGroup);
      httpsListener.addAction(`Nentaf${route.id}Route`, {
        priority: route.priority,
        conditions: [elbv2.ListenerCondition.hostHeaders([route.host])],
        action: elbv2.ListenerAction.forward([targetGroup]),
      });
    }
  }

  alb.addListener("HttpRedirect", {
    port: 80,
    open: false,
    defaultAction: elbv2.ListenerAction.redirect({
      protocol: "HTTPS",
      port: "443",
      permanent: true,
    }),
  });

  // --- AWS WAF ---
  // The ALB security group accepts only Cloudflare edges, so CF-Connecting-IP is
  // the trusted real-client boundary for the OAuth rate rules. AWS WAF ignores these
  // rules if that header is absent; Cloudflare supplies it on every origin request.
  // A present malformed value uses MATCH and is blocked instead of bypassing a rule.
  // "Some Cloudflare edge" is a weaker claim than "our Cloudflare zone": once
  // originSharedSecret is configured, the rate rules additionally require the
  // x-origin-auth header, so only requests from our own zone are ever aggregated.
  const waf = new wafv2.CfnWebACL(scope, "Waf", {
    scope: "REGIONAL",
    defaultAction: { allow: {} },
    visibilityConfig: {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName: "expense-tracker-waf",
    },
    rules: [
      ...buildIngressWafRules(
        props.appDomain,
        props.authDomain,
        props.originSharedSecret,
        props.nentaf,
      ),
    ],
  });
  const webAclName = cdk.Fn.select(0, cdk.Fn.split("|", waf.ref));

  new wafv2.CfnWebACLAssociation(scope, "WafAlbAssociation", {
    resourceArn: alb.loadBalancerArn,
    webAclArn: waf.attrArn,
  });

  return { alb, accessLogsBucket, webTargetGroup, nentafTargetGroups, webAclName };
}
