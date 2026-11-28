import * as cdk from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as kms from "aws-cdk-lib/aws-kms";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { LOCALIZED_SIGN_IN_EMAIL_LOCALES } from "@expense-budget-tracker/agent-shared/auth-email-copy";
import { Construct } from "constructs";

export interface AuthProps {
  preSignUpFn: lambda.IFunction;
  customEmailSenderFn: lambda.Function;
  customEmailSenderKey: kms.Key;
}

export interface AuthResult {
  userPool: cognito.UserPool;
  userPoolClient: cognito.UserPoolClient;
  localizedClientIdsJson: string;
}

function addBrowserClient(userPool: cognito.UserPool, id: string): cognito.UserPoolClient {
  const client = userPool.addClient(id, {
    generateSecret: false,
    supportedIdentityProviders: [
      cognito.UserPoolClientIdentityProvider.COGNITO,
    ],
    refreshTokenValidity: cdk.Duration.days(35),
    // Rotation forbids ALLOW_REFRESH_TOKEN_AUTH; the grace period covers the
    // concurrent inline refreshes a single page load issues through the proxy.
    refreshTokenRotationGracePeriod: cdk.Duration.seconds(60),
    // An empty allowlist grants writes to every attribute, including email.
    // Read attributes stay unset so ID tokens carry email and email_verified.
    writeAttributes: new cognito.ClientAttributes().withStandardAttributes({ fullname: true }),
    enableTokenRevocation: true,
  });
  // CDK L2 doesn't expose USER_AUTH.
  (client.node.defaultChild as cognito.CfnUserPoolClient).addPropertyOverride("ExplicitAuthFlows", ["ALLOW_USER_AUTH"]);
  return client;
}

export function auth(scope: Construct, props: AuthProps): AuthResult {
  const userPool = new cognito.UserPool(scope, "UserPool", {
    userPoolName: "expense-tracker-users",
    // The auth service creates accounts with AdminCreateUser; public SignUp is refused
    selfSignUpEnabled: false,
    signInAliases: { email: true },
    featurePlan: cognito.FeaturePlan.ESSENTIALS,
    signInPolicy: { allowedFirstAuthFactors: { password: true, emailOtp: true } },
    autoVerify: { email: true },
    customSenderKmsKey: props.customEmailSenderKey,
    keepOriginal: { email: true },
    lambdaTriggers: {
      preSignUp: props.preSignUpFn,
      customEmailSender: props.customEmailSenderFn,
    },
    removalPolicy: cdk.RemovalPolicy.RETAIN,
  });

  const userPoolClient = addBrowserClient(userPool, "AppClient");
  const stack = cdk.Stack.of(scope);
  const localizedClientIdsJson = stack.toJsonString(Object.fromEntries(
    LOCALIZED_SIGN_IN_EMAIL_LOCALES.map((locale) => [locale, addBrowserClient(userPool, `AppClient-${locale}`).userPoolClientId]),
  ));

  // The pool depends on the sender. A runtime lookup lets the sender read
  // client IDs without depending on the pool in CloudFormation.
  const parameterPath = `${cdk.Aws.STACK_NAME}/cognito-localized-client-ids`;
  const parameterName = `/${parameterPath}`;
  new ssm.StringParameter(scope, "CognitoLocalizedClientIds", {
    parameterName,
    simpleName: false,
    stringValue: localizedClientIdsJson,
  });
  props.customEmailSenderFn.addEnvironment("COGNITO_LOCALIZED_CLIENT_PARAMETER", parameterName);
  props.customEmailSenderFn.addToRolePolicy(new iam.PolicyStatement({
    actions: ["ssm:GetParameter"],
    resources: [stack.formatArn({
      service: "ssm",
      resource: "parameter",
      resourceName: parameterPath,
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    })],
  }));

  return {
    userPool,
    userPoolClient,
    localizedClientIdsJson,
  };
}
