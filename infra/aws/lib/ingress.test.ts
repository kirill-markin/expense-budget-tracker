import assert from "node:assert/strict";
import test from "node:test";
import type { IResolvable } from "aws-cdk-lib";
import type * as wafv2 from "aws-cdk-lib/aws-wafv2";
import {
  CHAT_SANDBOX_SQL_AUTHORIZATION_SCHEME,
  CHAT_SANDBOX_SQL_ROUTE_PATH,
  MAX_OAUTH_AUTHORIZE_QUERY_BYTES,
  MAX_OAUTH_LOGIN_QUERY_BYTES,
} from "@expense-budget-tracker/agent-shared";
import { buildIngressWafRules } from "./ingress";

const getRule = (
  rules: ReadonlyArray<wafv2.CfnWebACL.RuleProperty>,
  name: string,
): wafv2.CfnWebACL.RuleProperty => {
  const rule = rules.find((candidate) => candidate.name === name);
  if (rule === undefined) throw new Error(`Expected WAF rule ${name}`);
  return rule;
};

const requireStatement = (
  statement: IResolvable | wafv2.CfnWebACL.StatementProperty | undefined,
): wafv2.CfnWebACL.StatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF statement");
  }
  return statement;
};

const requireStatements = (
  statements:
    | Array<IResolvable | wafv2.CfnWebACL.StatementProperty>
    | IResolvable
    | undefined,
): ReadonlyArray<wafv2.CfnWebACL.StatementProperty> => {
  if (!Array.isArray(statements)) {
    throw new Error("Expected inline WAF statements");
  }
  return statements.map(requireStatement);
};

const requireRuleActionOverrides = (
  overrides:
    | Array<IResolvable | wafv2.CfnWebACL.RuleActionOverrideProperty>
    | IResolvable
    | undefined,
): ReadonlyArray<wafv2.CfnWebACL.RuleActionOverrideProperty> => {
  if (!Array.isArray(overrides)) {
    throw new Error("Expected inline WAF rule action overrides");
  }
  return overrides.map((override) => {
    if ("resolve" in override) {
      throw new Error("Expected an inline WAF rule action override");
    }
    return override;
  });
};

const requireRateBasedStatement = (
  statement: IResolvable | wafv2.CfnWebACL.RateBasedStatementProperty | undefined,
): wafv2.CfnWebACL.RateBasedStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF rate-based statement");
  }
  return statement;
};

const requireAndStatement = (
  statement: IResolvable | wafv2.CfnWebACL.AndStatementProperty | undefined,
): wafv2.CfnWebACL.AndStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF and statement");
  }
  return statement;
};

const requireOrStatement = (
  statement: IResolvable | wafv2.CfnWebACL.OrStatementProperty | undefined,
): wafv2.CfnWebACL.OrStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF or statement");
  }
  return statement;
};

const requireNotStatement = (
  statement: IResolvable | wafv2.CfnWebACL.NotStatementProperty | undefined,
): wafv2.CfnWebACL.NotStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF not statement");
  }
  return statement;
};

const requireByteMatchStatement = (
  statement: IResolvable | wafv2.CfnWebACL.ByteMatchStatementProperty | undefined,
): wafv2.CfnWebACL.ByteMatchStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF byte-match statement");
  }
  return statement;
};

const requireSizeConstraintStatement = (
  statement: IResolvable | wafv2.CfnWebACL.SizeConstraintStatementProperty | undefined,
): wafv2.CfnWebACL.SizeConstraintStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF size-constraint statement");
  }
  return statement;
};

const requireManagedRuleGroupStatement = (
  statement: IResolvable | wafv2.CfnWebACL.ManagedRuleGroupStatementProperty | undefined,
): wafv2.CfnWebACL.ManagedRuleGroupStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF managed-rule-group statement");
  }
  return statement;
};

const requireLabelMatchStatement = (
  statement: IResolvable | wafv2.CfnWebACL.LabelMatchStatementProperty | undefined,
): wafv2.CfnWebACL.LabelMatchStatementProperty => {
  if (statement === undefined || "resolve" in statement) {
    throw new Error("Expected an inline WAF label-match statement");
  }
  return statement;
};

const requireLabeledReblockException = (
  rule: wafv2.CfnWebACL.RuleProperty,
  label: string,
): wafv2.CfnWebACL.StatementProperty => {
  const reblock = requireAndStatement(requireStatement(rule.statement).andStatement);
  const reblockStatements = requireStatements(reblock.statements);
  assert.equal(
    requireLabelMatchStatement(reblockStatements[0]?.labelMatchStatement).key,
    label,
  );
  const exception = requireNotStatement(reblockStatements[1]?.notStatement);
  return requireStatement(exception.statement);
};

const assertBoundedGetRoute = (
  statement: wafv2.CfnWebACL.StatementProperty,
  host: string,
  path: string,
  maxBytes: number,
): void => {
  const and = requireAndStatement(statement.andStatement);
  const statements = requireStatements(and.statements);
  assert.deepEqual(
    statements.slice(0, 3).map((part) =>
      requireByteMatchStatement(part.byteMatchStatement).searchString),
    ["GET", host, path],
  );
  const sizeConstraint = requireSizeConstraintStatement(
    statements[3]?.sizeConstraintStatement,
  );
  assert.equal(
    sizeConstraint.comparisonOperator,
    "LE",
  );
  assert.equal(sizeConstraint.size, maxBytes);
  assert.deepEqual(
    sizeConstraint.fieldToMatch,
    { queryString: {} },
  );
};

test("WAF counts the managed query-size rule and re-blocks outside exact bounded auth GETs", (): void => {
  const rules = buildIngressWafRules("app.example.com", "auth.example.com", "");
  const managedRule = getRule(rules, "AWSManagedCommonRules");
  const managedStatement = requireStatement(managedRule.statement);
  const managedRuleGroup = requireManagedRuleGroupStatement(
    managedStatement.managedRuleGroupStatement,
  );
  const overrides = requireRuleActionOverrides(
    managedRuleGroup.ruleActionOverrides,
  );
  assert.deepEqual(
    overrides.map((override) => override.name),
    [
      "CrossSiteScripting_BODY",
      "SizeRestrictions_BODY",
      "SizeRestrictions_QUERYSTRING",
      "EC2MetaDataSSRF_BODY",
      "GenericRFI_BODY",
      "EC2MetaDataSSRF_QUERYARGUMENTS",
      "GenericRFI_QUERYARGUMENTS",
    ],
  );

  const queryRule = getRule(rules, "BlockUnexpectedQuerySizeMatches");
  const queryStatement = requireStatement(queryRule.statement);
  const reblock = requireAndStatement(queryStatement.andStatement);
  const reblockStatements = requireStatements(reblock.statements);
  assert.equal(
    requireLabelMatchStatement(reblockStatements[0]?.labelMatchStatement).key,
    "awswaf:managed:aws:core-rule-set:SizeRestrictions_QueryString",
  );
  const exception = requireNotStatement(reblockStatements[1]?.notStatement);
  const allowed = requireStatement(exception.statement);
  const allowedRouteGroup = requireOrStatement(allowed.orStatement);
  const allowedRoutes = requireStatements(allowedRouteGroup.statements);
  assert.equal(allowedRoutes.length, 2);
  assertBoundedGetRoute(
    allowedRoutes[0] ?? {},
    "auth.example.com",
    "/oauth/authorize",
    MAX_OAUTH_AUTHORIZE_QUERY_BYTES,
  );
  assertBoundedGetRoute(
    allowedRoutes[1] ?? {},
    "auth.example.com",
    "/login",
    MAX_OAUTH_LOGIN_QUERY_BYTES,
  );
});

test("WAF re-blocks large bodies outside the exact chat posts and the chat sandbox SQL bridge", (): void => {
  const rules = buildIngressWafRules("app.example.com", "auth.example.com", "");
  const routeRule = getRule(rules, "BlockUnexpectedBodySizeMatches");
  const allowed = requireLabeledReblockException(
    routeRule,
    "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body",
  );
  // The alarmed rule sees only body-accepting routes; the probe rule blocks the rest.
  assert.deepEqual(
    requireStatements(
      requireAndStatement(requireStatement(routeRule.statement).andStatement).statements,
    )[2],
    {
      orStatement: {
        statements: [
          {
            andStatement: {
              statements: [
                {
                  byteMatchStatement: {
                    fieldToMatch: { singleHeader: { Name: "host" } },
                    positionalConstraint: "EXACTLY",
                    searchString: "app.example.com",
                    textTransformations: [{ priority: 0, type: "LOWERCASE" }],
                  },
                },
                {
                  byteMatchStatement: {
                    fieldToMatch: { uriPath: {} },
                    positionalConstraint: "STARTS_WITH",
                    searchString: "/api/",
                    textTransformations: [{ priority: 0, type: "NONE" }],
                  },
                },
              ],
            },
          },
          {
            byteMatchStatement: {
              fieldToMatch: { singleHeader: { Name: "host" } },
              positionalConstraint: "EXACTLY",
              searchString: "auth.example.com",
              textTransformations: [{ priority: 0, type: "LOWERCASE" }],
            },
          },
        ],
      },
    },
  );
  const probeRule = getRule(rules, "BlockUnexpectedProbeBodySizeMatches");
  assert.deepEqual(probeRule.action, { block: {} });
  assert.deepEqual(probeRule.visibilityConfig, {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName: "expense-tracker-size-body-probe-reblock",
  });
  assert.equal(
    requireStatements(
      requireAndStatement(requireStatement(probeRule.statement).andStatement).statements,
    ).length,
    2,
  );
  assert.strictEqual(
    requireLabeledReblockException(
      probeRule,
      "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body",
    ),
    allowed,
  );
  const allowedRoutes = requireStatements(requireOrStatement(allowed.orStatement).statements);
  assert.deepEqual(
    allowedRoutes.map((route) =>
      requireStatements(requireAndStatement(route.andStatement).statements).map((condition) => {
        const match = requireByteMatchStatement(condition.byteMatchStatement);
        return [match.fieldToMatch, match.positionalConstraint, match.searchString];
      })),
    [
      ["/api/chat", "application/json"],
      ["/api/chat/new", "application/json"],
      ["/api/chat/transcriptions", "multipart/form-data"],
    ].map(([path, contentType]) => [
      [{ method: {} }, "EXACTLY", "POST"],
      [{ uriPath: {} }, "EXACTLY", path],
      [{ singleHeader: { Name: "host" } }, "EXACTLY", "app.example.com"],
      [{ singleHeader: { Name: "origin" } }, "EXACTLY", "https://app.example.com"],
      [{ singleHeader: { Name: "content-type" } }, "STARTS_WITH", contentType],
    ]).concat([[
      // The sandbox is a server-side client and sends no Origin header.
      [{ method: {} }, "EXACTLY", "POST"],
      [{ uriPath: {} }, "EXACTLY", CHAT_SANDBOX_SQL_ROUTE_PATH],
      [{ singleHeader: { Name: "host" } }, "EXACTLY", "app.example.com"],
      [{ singleHeader: { Name: "content-type" } }, "STARTS_WITH", "application/json"],
      [{ singleHeader: { Name: "authorization" } }, "STARTS_WITH", CHAT_SANDBOX_SQL_AUTHORIZATION_SCHEME.toLowerCase()],
    ]]),
  );
});

test("WAF re-blocks managed loopback body matches outside exact auth-host OAuth posts", (): void => {
  const rules = buildIngressWafRules("app.example.com", "auth.example.com", "");
  assert.deepEqual(
    rules.map((rule) => [rule.name, rule.priority]),
    [
      ["AWSManagedCommonRules", 0],
      ["BlockUnexpectedXssBodyMatches", 1],
      ["BlockUnexpectedBodySizeMatches", 2],
      ["BlockUnexpectedProbeBodySizeMatches", 3],
      ["BlockUnexpectedQuerySizeMatches", 4],
      ["BlockUnexpectedEc2MetadataSsrfBodyMatches", 5],
      ["BlockUnexpectedGenericRfiBodyMatches", 6],
      ["BlockUnexpectedEc2MetadataSsrfQueryMatches", 7],
      ["BlockUnexpectedGenericRfiQueryMatches", 8],
      ["AWSManagedKnownBadInputs", 9],
      ["RateLimitDynamicClientRegistration", 10],
      ["RateLimitOAuthTokenExchanges", 11],
    ],
  );

  const managedRule = getRule(rules, "AWSManagedCommonRules");
  const managedStatement = requireStatement(managedRule.statement);
  const managedRuleGroup = requireManagedRuleGroupStatement(
    managedStatement.managedRuleGroupStatement,
  );
  const overrides = requireRuleActionOverrides(
    managedRuleGroup.ruleActionOverrides,
  );
  assert.deepEqual(
    overrides.find((override) => override.name === "EC2MetaDataSSRF_BODY"),
    {
      name: "EC2MetaDataSSRF_BODY",
      actionToUse: { count: {} },
    },
  );
  assert.deepEqual(
    overrides.find((override) => override.name === "GenericRFI_BODY"),
    {
      name: "GenericRFI_BODY",
      actionToUse: { count: {} },
    },
  );

  const reblockRule = getRule(rules, "BlockUnexpectedEc2MetadataSsrfBodyMatches");
  assert.equal(reblockRule.priority, 5);
  assert.deepEqual(reblockRule.action, { block: {} });
  assert.deepEqual(reblockRule.visibilityConfig, {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName: "expense-tracker-ec2-metadata-ssrf-body-reblock",
  });

  const reblockStatement = requireStatement(reblockRule.statement);
  const reblock = requireAndStatement(reblockStatement.andStatement);
  const reblockStatements = requireStatements(reblock.statements);
  assert.equal(
    requireLabelMatchStatement(reblockStatements[0]?.labelMatchStatement).key,
    "awswaf:managed:aws:core-rule-set:EC2MetaDataSSRF_Body",
  );
  const exception = requireNotStatement(reblockStatements[1]?.notStatement);
  const allowedRequest = requireStatement(exception.statement);
  const allowedRouteGroup = requireOrStatement(allowedRequest.orStatement);
  const allowedRoutes = requireStatements(allowedRouteGroup.statements);
  assert.equal(allowedRoutes.length, 3);
  for (const [index, path, contentTypePrefix] of [
    [0, "/oauth/register", "application/json"],
    [1, "/oauth/authorize", "application/x-www-form-urlencoded"],
    [2, "/oauth/token", "application/x-www-form-urlencoded"],
  ] as const) {
    const allowedRouteAnd = requireAndStatement(allowedRoutes[index]?.andStatement);
    const allowedConditions = requireStatements(allowedRouteAnd.statements);
    assert.deepEqual(
      allowedConditions.map((condition) =>
        requireByteMatchStatement(condition.byteMatchStatement)),
      [
        {
          fieldToMatch: { singleHeader: { Name: "host" } },
          positionalConstraint: "EXACTLY",
          searchString: "auth.example.com",
          textTransformations: [{ priority: 0, type: "LOWERCASE" }],
        },
        {
          fieldToMatch: { method: {} },
          positionalConstraint: "EXACTLY",
          searchString: "POST",
          textTransformations: [{ priority: 0, type: "NONE" }],
        },
        {
          fieldToMatch: { uriPath: {} },
          positionalConstraint: "EXACTLY",
          searchString: path,
          textTransformations: [{ priority: 0, type: "NONE" }],
        },
        {
          fieldToMatch: { singleHeader: { Name: "content-type" } },
          positionalConstraint: "STARTS_WITH",
          searchString: contentTypePrefix,
          textTransformations: [{ priority: 0, type: "LOWERCASE" }],
        },
      ],
    );
  }

  const genericRfiRule = getRule(rules, "BlockUnexpectedGenericRfiBodyMatches");
  assert.equal(genericRfiRule.priority, 6);
  assert.deepEqual(genericRfiRule.action, { block: {} });
  assert.deepEqual(genericRfiRule.visibilityConfig, {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName: "expense-tracker-generic-rfi-body-reblock",
  });
  const genericRfiStatement = requireStatement(genericRfiRule.statement);
  const genericRfiReblock = requireAndStatement(genericRfiStatement.andStatement);
  const genericRfiStatements = requireStatements(genericRfiReblock.statements);
  assert.equal(
    requireLabelMatchStatement(genericRfiStatements[0]?.labelMatchStatement).key,
    "awswaf:managed:aws:core-rule-set:GenericRFI_Body",
  );
  const genericRfiException = requireNotStatement(
    genericRfiStatements[1]?.notStatement,
  );
  assert.strictEqual(
    requireStatement(genericRfiException.statement),
    allowedRequest,
  );
});

test("WAF counts the managed loopback query-argument rules and re-blocks outside exact bounded auth GETs", (): void => {
  const rules = buildIngressWafRules("app.example.com", "auth.example.com", "");
  const managedRule = getRule(rules, "AWSManagedCommonRules");
  const managedStatement = requireStatement(managedRule.statement);
  const managedRuleGroup = requireManagedRuleGroupStatement(
    managedStatement.managedRuleGroupStatement,
  );
  const overrides = requireRuleActionOverrides(
    managedRuleGroup.ruleActionOverrides,
  );
  for (const name of ["EC2MetaDataSSRF_QUERYARGUMENTS", "GenericRFI_QUERYARGUMENTS"]) {
    assert.deepEqual(
      overrides.find((override) => override.name === name),
      {
        name,
        actionToUse: { count: {} },
      },
    );
  }

  const boundedQueryRequest = requireLabeledReblockException(
    getRule(rules, "BlockUnexpectedQuerySizeMatches"),
    "awswaf:managed:aws:core-rule-set:SizeRestrictions_QueryString",
  );
  for (const [name, priority, label, metricName] of [
    [
      "BlockUnexpectedEc2MetadataSsrfQueryMatches",
      7,
      "awswaf:managed:aws:core-rule-set:EC2MetaDataSSRF_QueryArguments",
      "expense-tracker-ec2-metadata-ssrf-query-reblock",
    ],
    [
      "BlockUnexpectedGenericRfiQueryMatches",
      8,
      "awswaf:managed:aws:core-rule-set:GenericRFI_QueryArguments",
      "expense-tracker-generic-rfi-query-reblock",
    ],
  ] as const) {
    const rule = getRule(rules, name);
    assert.equal(rule.priority, priority);
    assert.deepEqual(rule.action, { block: {} });
    assert.deepEqual(rule.visibilityConfig, {
      sampledRequestsEnabled: true,
      cloudWatchMetricsEnabled: true,
      metricName,
    });
    assert.strictEqual(requireLabeledReblockException(rule, label), boundedQueryRequest);
  }
});

test("WAF rate limits exact dynamic client registration requests by trusted Cloudflare client IP", (): void => {
  const rules = buildIngressWafRules("app.example.com", "auth.example.com", "");
  const rule = getRule(rules, "RateLimitDynamicClientRegistration");
  assert.equal(rule.priority, 10);
  assert.deepEqual(rule.action, { block: {} });

  const statement = requireStatement(rule.statement);
  const rateBasedStatement = requireRateBasedStatement(statement.rateBasedStatement);
  assert.equal(rateBasedStatement.aggregateKeyType, "FORWARDED_IP");
  assert.equal(rateBasedStatement.evaluationWindowSec, 60);
  assert.equal(rateBasedStatement.limit, 10);
  assert.deepEqual(rateBasedStatement.forwardedIpConfig, {
    headerName: "CF-Connecting-IP",
    fallbackBehavior: "MATCH",
  });

  const scopeDownStatement = requireStatement(rateBasedStatement.scopeDownStatement);
  const scopeDown = requireAndStatement(scopeDownStatement.andStatement);
  const conditions = requireStatements(scopeDown.statements);
  assert.deepEqual(
    conditions.map((condition) =>
      requireByteMatchStatement(condition.byteMatchStatement).searchString),
    ["auth.example.com", "POST", "/oauth/register"],
  );
  assert.deepEqual(
    conditions.map((condition) =>
      requireByteMatchStatement(condition.byteMatchStatement).fieldToMatch),
    [
      { singleHeader: { Name: "host" } },
      { method: {} },
      { uriPath: {} },
    ],
  );
  assert.deepEqual(rule.visibilityConfig, {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName: "expense-tracker-dcr-rate-limit",
  });
});

test("WAF separately rate limits exact OAuth token exchanges by trusted Cloudflare client IP", (): void => {
  const rules = buildIngressWafRules("app.example.com", "auth.example.com", "");
  const rule = getRule(rules, "RateLimitOAuthTokenExchanges");
  assert.equal(rule.priority, 11);
  assert.deepEqual(rule.action, { block: {} });

  const statement = requireStatement(rule.statement);
  const rateBasedStatement = requireRateBasedStatement(statement.rateBasedStatement);
  assert.equal(rateBasedStatement.aggregateKeyType, "FORWARDED_IP");
  assert.equal(rateBasedStatement.evaluationWindowSec, 60);
  assert.equal(rateBasedStatement.limit, 60);
  assert.deepEqual(rateBasedStatement.forwardedIpConfig, {
    headerName: "CF-Connecting-IP",
    fallbackBehavior: "MATCH",
  });

  const scopeDownStatement = requireStatement(rateBasedStatement.scopeDownStatement);
  const scopeDown = requireAndStatement(scopeDownStatement.andStatement);
  const conditions = requireStatements(scopeDown.statements);
  assert.deepEqual(
    conditions.map((condition) =>
      requireByteMatchStatement(condition.byteMatchStatement).searchString),
    ["auth.example.com", "POST", "/oauth/token"],
  );
  assert.deepEqual(
    conditions.map((condition) =>
      requireByteMatchStatement(condition.byteMatchStatement).fieldToMatch),
    [
      { singleHeader: { Name: "host" } },
      { method: {} },
      { uriPath: {} },
    ],
  );
  assert.deepEqual(
    conditions.map((condition) =>
      requireByteMatchStatement(condition.byteMatchStatement).positionalConstraint),
    ["EXACTLY", "EXACTLY", "EXACTLY"],
  );
  assert.deepEqual(rule.visibilityConfig, {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName: "expense-tracker-oauth-token-rate-limit",
  });
});

test("WAF omits the origin-secret rule when no shared secret is configured", (): void => {
  const rules = buildIngressWafRules("app.example.com", "auth.example.com", "");
  assert.equal(
    rules.some((rule) => rule.name === "BlockRequestsWithoutOriginSharedSecret"),
    false,
  );
});

test("Nentaf WAF exceptions match exact host and origin pairs and share the existing rule priorities", (): void => {
  const appDomain = "app.example.com";
  const authDomain = "auth.example.com";
  const nentaf = { appDomain: "app.nentaf.example", authDomain: "auth.nentaf.example" };
  const secret = "fixture-origin-auth";
  const legacy = buildIngressWafRules(appDomain, authDomain, secret);
  const rules = buildIngressWafRules(appDomain, authDomain, secret, nentaf);
  const namesAndPriorities = (entries: typeof rules): Array<ReadonlyArray<string | number>> =>
    entries.map((rule) => [rule.name, rule.priority]);
  assert.deepEqual(namesAndPriorities(rules), namesAndPriorities(legacy));
  assert.deepEqual(
    getRule(rules, "BlockRequestsWithoutOriginSharedSecret"),
    getRule(legacy, "BlockRequestsWithoutOriginSharedSecret"),
  );
  const exception = requireLabeledReblockException(
    getRule(rules, "BlockUnexpectedBodySizeMatches"),
    "awswaf:managed:aws:core-rule-set:SizeRestrictions_Body",
  );
  const branches = requireStatements(requireOrStatement(exception.orStatement).statements);
  assert.equal(branches.length, 8);
  const search = (branch: wafv2.CfnWebACL.StatementProperty): Array<string | undefined> =>
    requireStatements(requireAndStatement(branch.andStatement).statements)
      .map((statement) => requireByteMatchStatement(statement.byteMatchStatement).searchString);
  for (const [index, host] of [appDomain, nentaf.appDomain].entries()) {
    const sources = branches.slice(index * 4, (index + 1) * 4).map(search);
    assert.deepEqual(sources.map((fields) => fields[2]), [host, host, host, host]);
    assert.deepEqual(sources.slice(0, 3).map((fields) => fields[3]), Array(3).fill(`https://${host}`));
    assert.deepEqual(sources[3], [
      "POST", CHAT_SANDBOX_SQL_ROUTE_PATH, host, "application/json", CHAT_SANDBOX_SQL_AUTHORIZATION_SCHEME.toLowerCase(),
    ]);
  }
});

test("WAF stays byte-for-byte unchanged for a blank or whitespace-only origin secret", (): void => {
  const unset = buildIngressWafRules("app.example.com", "auth.example.com", "");
  for (const blank of ["   ", "\n", "\t "]) {
    assert.deepEqual(
      buildIngressWafRules("app.example.com", "auth.example.com", blank),
      unset,
    );
  }
});

test("WAF trims padding around the configured origin secret", (): void => {
  const padded = buildIngressWafRules(
    "app.example.com",
    "auth.example.com",
    "  s3cret-value\n",
  );
  const rule = getRule(padded, "BlockRequestsWithoutOriginSharedSecret");
  const negation = requireNotStatement(requireStatement(rule.statement).notStatement);
  assert.equal(
    requireByteMatchStatement(
      requireStatement(negation.statement).byteMatchStatement,
    ).searchString,
    "s3cret-value",
  );
  assert.deepEqual(
    padded,
    buildIngressWafRules("app.example.com", "auth.example.com", "s3cret-value"),
  );
});

// Rate-based rules aggregate every request they evaluate, and a later terminating
// rule does not un-count it. Requests that did not come through our Cloudflare zone
// must therefore be excluded from the scope-down, not merely blocked afterwards.
test("WAF rate limits only requests carrying the configured origin secret", (): void => {
  const rules = buildIngressWafRules(
    "app.example.com",
    "auth.example.com",
    "s3cret-value",
  );
  for (const name of [
    "RateLimitDynamicClientRegistration",
    "RateLimitOAuthTokenExchanges",
  ]) {
    const rule = getRule(rules, name);
    const rateBasedStatement = requireRateBasedStatement(
      requireStatement(rule.statement).rateBasedStatement,
    );
    const scopeDown = requireAndStatement(
      requireStatement(rateBasedStatement.scopeDownStatement).andStatement,
    );
    const conditions = requireStatements(scopeDown.statements);
    assert.deepEqual(
      requireByteMatchStatement(conditions.at(-1)?.byteMatchStatement),
      {
        fieldToMatch: { singleHeader: { Name: "x-origin-auth" } },
        positionalConstraint: "EXACTLY",
        searchString: "s3cret-value",
        textTransformations: [{ priority: 0, type: "NONE" }],
      },
    );
  }
});

test("WAF blocks requests without the exact configured origin secret header", (): void => {
  const rules = buildIngressWafRules(
    "app.example.com",
    "auth.example.com",
    "s3cret-value",
  );
  const rule = getRule(rules, "BlockRequestsWithoutOriginSharedSecret");
  assert.equal(rule.priority, 12);
  assert.deepEqual(rule.action, { block: {} });

  const statement = requireStatement(rule.statement);
  const negation = requireNotStatement(statement.notStatement);
  const byteMatch = requireByteMatchStatement(
    requireStatement(negation.statement).byteMatchStatement,
  );
  assert.deepEqual(byteMatch.fieldToMatch, { singleHeader: { Name: "x-origin-auth" } });
  assert.equal(byteMatch.positionalConstraint, "EXACTLY");
  assert.equal(byteMatch.searchString, "s3cret-value");
  assert.deepEqual(byteMatch.textTransformations, [{ priority: 0, type: "NONE" }]);
  assert.deepEqual(rule.visibilityConfig, {
    sampledRequestsEnabled: true,
    cloudWatchMetricsEnabled: true,
    metricName: "expense-tracker-origin-secret-block",
  });
});
