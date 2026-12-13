import * as cdk from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as ecs from "aws-cdk-lib/aws-ecs";
import { DockerImageAsset, Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as rds from "aws-cdk-lib/aws-rds";
import * as logs from "aws-cdk-lib/aws-logs";
import * as s3 from "aws-cdk-lib/aws-s3";
import { Construct } from "constructs";
import * as path from "path";
import { CHAT_FILES_EXPIRATION_DAYS, CHAT_FILES_OBJECT_PREFIX } from "./chat-files-bucket";
import type { BrowserDomains, NentafDomains } from "./nentaf-domains";
import type { SentryDeployment } from "./sentry-deployment";
import type { WebsiteAnalyticsDbSecrets } from "./website-analytics";
import { WEBSITE_ANALYTICS_API_DOMAIN } from "./website-analytics-gateway";

export interface ComputeProps extends BrowserDomains {
  sentry: SentryDeployment;
  sentryBackendDsnSecret: cdk.aws_secretsmanager.ISecret | undefined;
  vpc: ec2.Vpc;
  ecsSg: ec2.SecurityGroup;
  db: rds.DatabaseInstance;
  chatFilesBucket: s3.Bucket;
  chatSandboxFn: lambda.IFunction;
  appDbSecret: cdk.aws_secretsmanager.Secret;
  authDbSecret: cdk.aws_secretsmanager.Secret;
  workerDbSecret: cdk.aws_secretsmanager.Secret;
  adminReaderDbSecret: cdk.aws_secretsmanager.Secret;
  adminAnalyticsDbSecret: cdk.aws_secretsmanager.Secret;
  analyticsDbSecrets?: WebsiteAnalyticsDbSecrets;
  sessionEncryptionKeySecret: cdk.aws_secretsmanager.Secret;
  openaiApiKeySecret: cdk.aws_secretsmanager.Secret;
  chatSandboxBridgeSecret: cdk.aws_secretsmanager.Secret;
  userPoolId: string;
  userPoolArn: string;
  userPoolClientId: string;
  localizedClientIdsJson: string;
  nentaf?: NentafDomains;
  adminEmails: string;
  demoEmailDostip: string;
  demoPasswordSecret: cdk.aws_secretsmanager.ISecret | null;
}

export interface BrowserServices {
  webService: ecs.FargateService;
  webContainer: ecs.ContainerDefinition;
  authService: ecs.FargateService;
  adminService: ecs.FargateService;
}

export interface ComputeResult extends BrowserServices {
  cluster: ecs.Cluster;
  webLogGroup: logs.LogGroup;
  authLogGroup: logs.LogGroup;
  adminLogGroup: logs.LogGroup;
  nentaf?: NentafDomains & BrowserServices;
  migrateTaskDef: ecs.FargateTaskDefinition;
  migrateLogGroup: logs.LogGroup;
}

export function compute(scope: Construct, props: ComputeProps): ComputeResult {
  // --- ECS Cluster + Web Service ---
  // Docker images are built and pushed by CDK via fromAsset() — no manual ECR repos needed.
  // CDK uses the bootstrap ECR repo (cdk-hnb659fds-container-assets-*) for image storage.
  const webDockerAssetExclude = [
    "**",
    "!.npmrc",
    "!package.json",
    "!package-lock.json",
    "!apps",
    "apps/**",
    "!apps/auth",
    "apps/auth/**",
    "!apps/auth/package.json",
    "!apps/sandbox",
    "apps/sandbox/**",
    // The web build imports apps/sandbox/src/contract.ts as source - it is the
    // single definition of the request and response shapes the web task and the
    // chat sandbox Lambda must agree on. That one file, and nothing else from
    // this workspace: it imports only zod, deliberately, so the web build's
    // graph never reaches a second file here.
    //
    // The intermediate `src` is deliberately NOT un-excluded. Measured against
    // aws-cdk-lib 2.272.0's own DockerIgnoreStrategy: adding "!apps/sandbox/src"
    // re-includes that whole directory, 15 files, among them bashOperation.ts,
    // which imports just-bash. It is not needed either, because that strategy
    // auto-adds the ancestor negations of every "!" pattern to the instance it
    // uses to decide whether to DESCEND into a directory, while the instance
    // that decides whether to COPY a file keeps "apps/sandbox/**" - so the
    // walker reaches this file without the directory being re-included.
    //
    // apps/sandbox/package.json stays excluded, which is what keeps just-bash's
    // 91 MB vendored CPython tree out of this image: every Dockerfile copies
    // the package.json files it wants by explicit path, and `npm ci` reconciles
    // the lockfile without this workspace.
    "!apps/sandbox/src/contract.ts",
    "!apps/sql-api",
    "apps/sql-api/**",
    "!apps/sql-api/package.json",
    "!apps/web",
    "!apps/web/**",
    "apps/web/public/pdfjs-assets",
    "apps/web/public/pdfjs-assets/**",
    "!apps/worker",
    "apps/worker/**",
    "!apps/worker/package.json",
    "!infra",
    "infra/**",
    "!infra/aws",
    "infra/aws/**",
    "!infra/aws/package.json",
    "!packages",
    "packages/**",
    "!packages/agent-shared",
    "!packages/agent-shared/**",
    "!packages/sentry-policy",
    "!packages/sentry-policy/**",
    "packages/sentry-policy/dist",
    "packages/sentry-policy/dist/**",
  ];
  const authDockerAssetExclude = [
    "**",
    "!.npmrc",
    "!package.json",
    "!package-lock.json",
    "!apps",
    "apps/**",
    "!apps/auth",
    "!apps/auth/**",
    "!apps/sql-api",
    "apps/sql-api/**",
    "!apps/sql-api/package.json",
    "!apps/web",
    "apps/web/**",
    "!apps/web/package.json",
    "!apps/worker",
    "apps/worker/**",
    "!apps/worker/package.json",
    "!infra",
    "infra/**",
    "!infra/aws",
    "infra/aws/**",
    "!infra/aws/package.json",
    "!packages",
    "packages/**",
    "!packages/agent-shared",
    "!packages/agent-shared/**",
    "!packages/sentry-policy",
    "!packages/sentry-policy/**",
    "packages/sentry-policy/dist",
    "packages/sentry-policy/dist/**",
  ];
  // Mirrors exactly what apps/admin/Dockerfile copies. The root .dockerignore
  // patterns come first in the list CDK applies, so "!apps/admin/**" would
  // re-include local node_modules and .next output without the two re-excludes.
  const adminDockerAssetExclude = [
    "**",
    "!.npmrc",
    "!package.json",
    "!package-lock.json",
    "!apps",
    "apps/**",
    "!apps/admin",
    "!apps/admin/**",
    "apps/admin/node_modules",
    "apps/admin/node_modules/**",
    "apps/admin/.next",
    "apps/admin/.next/**",
    // globals.css imports these two web stylesheets by relative path. As with
    // apps/sandbox/src/contract.ts above, the intermediate directories stay
    // excluded: the walker still descends to these exact files.
    "!apps/web",
    "apps/web/**",
    "!apps/web/configureSentry.ts",
    "!apps/web/src/server/sentry.ts",
    "!apps/web/src/app/styles/tokens.css",
    "!apps/web/src/app/styles/reset.css",
    "!packages",
    "packages/**",
    "!packages/agent-shared",
    "!packages/agent-shared/**",
    "!packages/sentry-policy",
    "!packages/sentry-policy/**",
    "packages/sentry-policy/dist",
    "packages/sentry-policy/dist/**",
  ];
  const migrateDockerAssetExclude = [
    "**",
    "!db",
    "!db/**",
    "!infra",
    "infra/**",
    "!infra/docker",
    "infra/docker/**",
    "!infra/docker/Dockerfile.migrate",
    "!infra/docker/migrate-entrypoint.sh",
    "!scripts",
    "scripts/**",
    "!scripts/migrate.sh",
  ];
  const cluster = new ecs.Cluster(scope, "Cluster", { vpc: props.vpc });

  const webDockerImageAsset = new DockerImageAsset(scope, "WebDockerImageAsset", {
    ...props.sentry.web.image,
    directory: path.join(__dirname, "../../.."),
    file: "apps/web/Dockerfile",
    exclude: webDockerAssetExclude,
    ignoreMode: cdk.IgnoreMode.DOCKER,
    platform: Platform.LINUX_ARM64,
  });

  const authImage = ecs.ContainerImage.fromAsset(path.join(__dirname, "../../.."), {
    ...props.sentry.backend.image,
    file: "apps/auth/Dockerfile",
    exclude: authDockerAssetExclude,
    ignoreMode: cdk.IgnoreMode.DOCKER,
    platform: Platform.LINUX_ARM64,
  });
  const adminImage = ecs.ContainerImage.fromAsset(path.join(__dirname, "../../.."), {
    ...props.sentry.backend.image,
    file: "apps/admin/Dockerfile",
    exclude: adminDockerAssetExclude,
    ignoreMode: cdk.IgnoreMode.DOCKER,
    platform: Platform.LINUX_ARM64,
  });

  const webLogGroup = new logs.LogGroup(scope, "WebLogGroup", {
    logGroupName: "/expense-tracker/web",
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const authLogGroup = new logs.LogGroup(scope, "AuthLogGroup", {
    logGroupName: "/expense-tracker/auth",
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const adminLogGroup = new logs.LogGroup(scope, "AdminLogGroup", {
    logGroupName: "/expense-tracker/admin",
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  const browserResources = {
    cluster,
    webImage: ecs.ContainerImage.fromDockerImageAsset(webDockerImageAsset),
    authImage,
    adminImage,
    webLogGroup,
    authLogGroup,
    adminLogGroup,
  };
  const legacy = createBrowserServices(scope, props, {
    appDomain: props.appDomain,
    authDomain: props.authDomain,
    adminDomain: props.adminDomain,
  }, browserResources);
  const nentaf = props.nentaf === undefined ? undefined : {
    ...props.nentaf,
    ...createBrowserServices(new Construct(scope, "Nentaf"), props, props.nentaf, browserResources),
  };

  // Auto-scaling: 1–3 tasks, scale on CPU. Hard cap at 3 to limit cost.
  const scaling = legacy.webService.autoScaleTaskCount({
    minCapacity: 1,
    maxCapacity: 3,
  });
  scaling.scaleOnCpuUtilization("CpuScaling", {
    targetUtilizationPercent: 70,
    scaleInCooldown: cdk.Duration.minutes(10),
    scaleOutCooldown: cdk.Duration.minutes(3),
  });

  // --- Migration Task Definition (one-off, not a service) ---
  const migrateTaskDef = new ecs.FargateTaskDefinition(scope, "MigrateTask", {
    cpu: 256,
    memoryLimitMiB: 512,
    runtimePlatform: {
      cpuArchitecture: ecs.CpuArchitecture.ARM64,
      operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
    },
  });

  const migrateLogGroup = new logs.LogGroup(scope, "MigrateLogGroup", {
    logGroupName: "/expense-tracker/migrate",
    retention: logs.RetentionDays.ONE_MONTH,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
  });

  // Migration needs the DB owner (tracker) credentials to run DDL + create the app role.
  migrateTaskDef.addContainer("migrate", {
    image: ecs.ContainerImage.fromAsset(path.join(__dirname, "../../.."), {
      file: "infra/docker/Dockerfile.migrate",
      platform: Platform.LINUX_ARM64,
      exclude: migrateDockerAssetExclude,
      ignoreMode: cdk.IgnoreMode.DOCKER,
    }),
    environment: {
      DB_HOST: props.db.dbInstanceEndpointAddress,
      DB_NAME: "tracker",
    },
    secrets: {
      DB_USER: ecs.Secret.fromSecretsManager(props.db.secret!, "username"),
      DB_PASSWORD: ecs.Secret.fromSecretsManager(props.db.secret!, "password"),
      APP_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.appDbSecret, "password"),
      AUTH_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.authDbSecret, "password"),
      WORKER_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.workerDbSecret, "password"),
      ADMIN_READER_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.adminReaderDbSecret, "password"),
      ADMIN_ANALYTICS_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.adminAnalyticsDbSecret, "password"),
      ...(props.analyticsDbSecrets === undefined ? {} : {
        PRODUCT_EVENTS_WRITER_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.analyticsDbSecrets.writer, "password"),
        PRODUCT_EVENTS_RETENTION_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.analyticsDbSecrets.retention, "password"),
        PRODUCT_EVENTS_COVERAGE_DB_PASSWORD: ecs.Secret.fromSecretsManager(props.analyticsDbSecrets.coverage, "password"),
      }),
    },
    logging: ecs.LogDrivers.awsLogs({
      logGroup: migrateLogGroup,
      streamPrefix: "migrate",
    }),
  });

  return {
    cluster,
    ...legacy,
    nentaf,
    webLogGroup,
    authLogGroup,
    adminLogGroup,
    migrateTaskDef,
    migrateLogGroup,
  };
}

type BrowserResources = Readonly<{
  cluster: ecs.Cluster;
  webImage: ecs.ContainerImage;
  authImage: ecs.ContainerImage;
  adminImage: ecs.ContainerImage;
  webLogGroup: logs.LogGroup;
  authLogGroup: logs.LogGroup;
  adminLogGroup: logs.LogGroup;
}>;

// The three parallel services add at most seven pool connections (including two
// for web telemetry) at desired count or fourteen while tasks overlap.
const NENTAF_DATABASE_POOL_LIMITS = { web: "2", auth: "2", admin: "1" } as const;

const serviceDeploymentProps = {
  circuitBreaker: { enable: true, rollback: true },
  minHealthyPercent: 100,
  maxHealthyPercent: 200,
  healthCheckGracePeriod: cdk.Duration.minutes(3),
} satisfies Pick<
  ecs.FargateServiceProps,
  "circuitBreaker" | "minHealthyPercent" | "maxHealthyPercent" | "healthCheckGracePeriod"
>;

function createBrowserServices(
  scope: Construct,
  props: ComputeProps,
  domains: BrowserDomains & Partial<Pick<NentafDomains, "apiDomain" | "mcpDomain">>,
  resources: BrowserResources,
): BrowserServices {
  const { cluster, webImage, authImage, adminImage, webLogGroup, authLogGroup, adminLogGroup } = resources;
  const backendSentrySecrets: Readonly<Record<string, ecs.Secret>> = props.sentryBackendDsnSecret === undefined ? {} : {
    SENTRY_DSN: ecs.Secret.fromSecretsManager(props.sentryBackendDsnSecret),
  };
  const { SENTRY_DSN: publicWebDsn, ...webSentryMetadata } = props.sentry.web.runtime;
  const poolLimits = domains.apiDomain === undefined ? undefined : NENTAF_DATABASE_POOL_LIMITS;
  const baseDomain = domains.appDomain.slice("app.".length);
  const cookieDomain = `.${baseDomain}`;
  const webTaskDef = new ecs.FargateTaskDefinition(scope, "WebTask", {
    cpu: 1024,
    memoryLimitMiB: 2048,
    runtimePlatform: {
      cpuArchitecture: ecs.CpuArchitecture.ARM64,
      operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
    },
  });

  const webContainer = webTaskDef.addContainer("web", {
    image: webImage,
    portMappings: [{ containerPort: 8080 }],
    // Full list of ECS env vars is also documented in .env.example
    environment: {
      ...props.sentry.web.runtime,
      AUTH_MODE: "cognito",
      HOSTNAME: "0.0.0.0",
      CORS_ORIGIN: `https://${domains.appDomain}`,
      AUTH_DOMAIN: domains.authDomain,
      ...(domains.apiDomain === undefined ? {} : { PUBLIC_API_BASE_URL: `https://${domains.apiDomain}/v1` }),
      ...(domains.mcpDomain === undefined ? {} : { PUBLIC_MCP_URL: `https://${domains.mcpDomain}/mcp` }),
      COOKIE_DOMAIN: cookieDomain,
      COGNITO_USER_POOL_ID: props.userPoolId,
      COGNITO_CLIENT_ID: props.userPoolClientId,
      COGNITO_LOCALIZED_CLIENT_IDS: props.localizedClientIdsJson,
      COGNITO_REGION: cdk.Aws.REGION,
      DB_HOST: props.db.dbInstanceEndpointAddress,
      DB_NAME: "tracker",
      DB_USER: "app",
      ...(poolLimits === undefined ? {} : { DB_POOL_MAX_CONNECTIONS: poolLimits.web }),
      CHAT_FILES_BUCKET: props.chatFilesBucket.bucketName,
      CHAT_FILES_S3_REGION: cdk.Aws.REGION,
      // The bucket's own lifecycle rule, so the app can give an upload whose
      // object has already expired a permanent verdict instead of retrying a
      // read that can never succeed again.
      CHAT_FILES_EXPIRATION_DAYS: String(CHAT_FILES_EXPIRATION_DAYS),
      // CHAT_FILES_S3_ENDPOINT stays unset on AWS: it exists so a self-hosted
      // deployment can point the same code at an S3-compatible service, which
      // is also the only place path-style addressing is needed.
      CHAT_FILES_S3_FORCE_PATH_STYLE: "false",
      CHAT_SANDBOX_FUNCTION_NAME: props.chatSandboxFn.functionName,
      // RDS certs are signed by Amazon's CA, not in the Node.js trust store.
      // Points to the CA bundle downloaded in apps/web/Dockerfile.
      NODE_EXTRA_CA_CERTS: "/app/rds-global-bundle.pem",
      ...(props.demoEmailDostip !== "" ? { DEMO_EMAIL_DOSTIP: props.demoEmailDostip } : {}),
    },
    secrets: {
      DB_PASSWORD: ecs.Secret.fromSecretsManager(props.appDbSecret, "password"),
      SESSION_ENCRYPTION_KEY: ecs.Secret.fromSecretsManager(props.sessionEncryptionKeySecret),
      OPENAI_API_KEY: ecs.Secret.fromSecretsManager(props.openaiApiKeySecret),
      CHAT_SANDBOX_BRIDGE_SECRET: ecs.Secret.fromSecretsManager(props.chatSandboxBridgeSecret),
    },
    logging: ecs.LogDrivers.awsLogs({
      logGroup: webLogGroup,
      streamPrefix: "web",
    }),
    stopTimeout: cdk.Duration.seconds(120),
    healthCheck: {
      command: ["CMD-SHELL", "wget --no-verbose --tries=1 --spider http://localhost:8080/api/live || exit 1"],
      interval: cdk.Duration.seconds(30),
      timeout: cdk.Duration.seconds(5),
      retries: 3,
      startPeriod: cdk.Duration.seconds(60),
    },
  });

  webTaskDef.addToTaskRolePolicy(new iam.PolicyStatement({
    actions: [
      "ecs:GetTaskProtection",
      "ecs:UpdateTaskProtection",
    ],
    resources: poolLimits === undefined ? ["*"] : [cdk.Stack.of(scope).formatArn({
      service: "ecs",
      resource: "task",
      resourceName: `${cluster.clusterName}/*`,
      arnFormat: cdk.ArnFormat.SLASH_RESOURCE_NAME,
    })],
  }));

  props.chatFilesBucket.grantReadWrite(
    webTaskDef.taskRole,
    `${CHAT_FILES_OBJECT_PREFIX}*`,
  );

  webTaskDef.addToTaskRolePolicy(new iam.PolicyStatement({
    actions: ["cognito-idp:AdminDisableUser", "cognito-idp:AdminDeleteUser"],
    resources: [props.userPoolArn],
  }));

  webTaskDef.addToTaskRolePolicy(new iam.PolicyStatement({
    actions: ["lambda:InvokeFunction"],
    resources: [props.chatSandboxFn.functionArn],
  }));

  // Near-zero-downtime rolling update: with the ECS defaults (minHealthyPercent=100%,
  // maxPercent=200%) a new task starts alongside the old one. ALB routes traffic to
  // both until the new task is live, then drains the old one (deregistration delay 300s).
  // Database readiness is checked separately after deploy, so schema changes must remain
  // backward-compatible for at least one rollout.
  const webService = new ecs.FargateService(scope, "WebService", {
    cluster,
    taskDefinition: webTaskDef,
    desiredCount: 1,
    assignPublicIp: false,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    securityGroups: [props.ecsSg],
    ...serviceDeploymentProps,
  });
  webService.node.addDependency(webTaskDef.taskRole);

  // --- Auth Service ---
  const authTaskDef = new ecs.FargateTaskDefinition(scope, "AuthTask", {
    cpu: 256,
    memoryLimitMiB: 512,
    runtimePlatform: {
      cpuArchitecture: ecs.CpuArchitecture.ARM64,
      operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
    },
  });

  authTaskDef.addContainer("auth", {
    image: authImage,
    portMappings: [{ containerPort: 8081 }],
    environment: {
      ...props.sentry.backend.runtime,
      ...(publicWebDsn === undefined ? {} : { ...webSentryMetadata, AUTH_BROWSER_SENTRY_DSN: publicWebDsn }),
      PORT: "8081",
      COGNITO_CLIENT_ID: props.userPoolClientId,
      COGNITO_LOCALIZED_CLIENT_IDS: props.localizedClientIdsJson,
      // Activate after the sender and all browser session consumers are deployed.
      COGNITO_LOCALIZED_EMAIL_ENABLED: "true",
      COGNITO_USER_POOL_ID: props.userPoolId,
      COGNITO_REGION: cdk.Aws.REGION,
      ALLOWED_REDIRECT_URIS: `https://${domains.appDomain},https://${domains.adminDomain}`,
      COOKIE_DOMAIN: cookieDomain,
      OAUTH_ISSUER: `https://${domains.authDomain}`,
      OAUTH_RESOURCE: `https://mcp.${baseDomain}/mcp`,
      ...(domains.apiDomain === undefined ? {} : { PUBLIC_API_BASE_URL: `https://${domains.apiDomain}/v1` }),
      ...(domains.authDomain === props.authDomain && props.nentaf?.legacyBrowserLoginCutover === true ? {
        NENTAF_BROWSER_LOGIN_ORIGIN: `https://${props.nentaf.authDomain}`,
      } : {}),
      DB_HOST: props.db.dbInstanceEndpointAddress,
      DB_NAME: "tracker",
      DB_USER: "auth_service",
      ...(poolLimits === undefined ? {} : { DB_POOL_MAX_CONNECTIONS: poolLimits.auth }),
      NODE_EXTRA_CA_CERTS: "/app/rds-global-bundle.pem",
      ...(props.demoEmailDostip !== "" ? { DEMO_EMAIL_DOSTIP: props.demoEmailDostip } : {}),
    },
    secrets: {
      DB_PASSWORD: ecs.Secret.fromSecretsManager(props.authDbSecret, "password"),
      SESSION_ENCRYPTION_KEY: ecs.Secret.fromSecretsManager(props.sessionEncryptionKeySecret),
      ...(props.demoPasswordSecret !== null ? { DEMO_PASSWORD_DOSTIP: ecs.Secret.fromSecretsManager(props.demoPasswordSecret) } : {}),
      ...backendSentrySecrets,
    },
    logging: ecs.LogDrivers.awsLogs({
      logGroup: authLogGroup,
      streamPrefix: "auth",
    }),
    healthCheck: {
      command: ["CMD-SHELL", "wget --no-verbose --tries=1 --spider http://localhost:8081/health || exit 1"],
      interval: cdk.Duration.seconds(30),
      timeout: cdk.Duration.seconds(5),
      retries: 3,
      startPeriod: cdk.Duration.seconds(60),
    },
  });

  authTaskDef.addToTaskRolePolicy(new iam.PolicyStatement({
    actions: [
      "cognito-idp:AdminGetUser",
      "cognito-idp:AdminCreateUser",
      "cognito-idp:AdminSetUserPassword",
    ],
    resources: [props.userPoolArn],
  }));

  const authService = new ecs.FargateService(scope, "AuthService", {
    cluster,
    taskDefinition: authTaskDef,
    desiredCount: 1,
    assignPublicIp: false,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    securityGroups: [props.ecsSg],
    ...serviceDeploymentProps,
  });

  authService.node.addDependency(authTaskDef.obtainExecutionRole());

  // --- Admin Service ---
  const adminTaskDef = new ecs.FargateTaskDefinition(scope, "AdminTask", {
    cpu: 256,
    memoryLimitMiB: 512,
    runtimePlatform: {
      cpuArchitecture: ecs.CpuArchitecture.ARM64,
      operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
    },
  });

  // Environment parsed by apps/admin/src/server/config.ts.
  adminTaskDef.addContainer("admin", {
    image: adminImage,
    portMappings: [{ containerPort: 8080 }],
    environment: {
      ...props.sentry.backend.runtime,
      ADMIN_AUTH_MODE: "cognito",
      ADMIN_ORIGIN: `https://${domains.adminDomain}`,
      AUTH_DOMAIN: domains.authDomain,
      COOKIE_DOMAIN: cookieDomain,
      COGNITO_REGION: cdk.Aws.REGION,
      COGNITO_USER_POOL_ID: props.userPoolId,
      COGNITO_CLIENT_ID: props.userPoolClientId,
      COGNITO_LOCALIZED_CLIENT_IDS: props.localizedClientIdsJson,
      ADMIN_EMAILS: props.adminEmails,
      ...(domains.apiDomain === WEBSITE_ANALYTICS_API_DOMAIN ? { ADMIN_WEBSITE_ANALYTICS_ENABLED: "true" } : {}),
      // Always set: an empty value is the deliberate "exclude nobody extra".
      ANALYTICS_EXCLUDED_EMAILS: props.demoEmailDostip,
      DB_HOST: props.db.dbInstanceEndpointAddress,
      DB_NAME: "tracker",
      DB_USER: "admin_analytics",
      ...(poolLimits === undefined ? {} : { DB_POOL_MAX_CONNECTIONS: poolLimits.admin }),
      NODE_EXTRA_CA_CERTS: "/app/rds-global-bundle.pem",
    },
    secrets: {
      DB_PASSWORD: ecs.Secret.fromSecretsManager(props.adminAnalyticsDbSecret, "password"),
      ...backendSentrySecrets,
    },
    logging: ecs.LogDrivers.awsLogs({
      logGroup: adminLogGroup,
      streamPrefix: "admin",
    }),
    healthCheck: {
      command: ["CMD-SHELL", "wget --no-verbose --tries=1 --spider http://localhost:8080/health || exit 1"],
      interval: cdk.Duration.seconds(30),
      timeout: cdk.Duration.seconds(5),
      retries: 3,
      startPeriod: cdk.Duration.seconds(60),
    },
  });

  const adminService = new ecs.FargateService(scope, "AdminService", {
    cluster,
    taskDefinition: adminTaskDef,
    desiredCount: 1,
    assignPublicIp: false,
    vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
    securityGroups: [props.ecsSg],
    ...serviceDeploymentProps,
  });

  adminService.node.addDependency(adminTaskDef.obtainExecutionRole());

  return { webService, webContainer, authService, adminService };
}
