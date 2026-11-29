import * as cdk from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import { Construct } from "constructs";
import { networking } from "./networking";
import { auth } from "./auth";
import { customEmailSenderKey } from "./custom-email-sender";
import { database } from "./database";
import { secrets } from "./secrets";
import { chatFilesBucket } from "./chat-files-bucket";
import { compute } from "./compute";
import { ingress } from "./ingress";
import { fxFetcher } from "./fx-fetcher";
import { apiGateway } from "./api-gateway";
import { mcpGateway } from "./mcp-gateway";
import { monitoring } from "./monitoring";
import { ciCd } from "./ci-cd";
import { backupPlan } from "./backup";
import { outputs } from "./outputs";
import { lambdaImageCandidates, lambdaImageCode } from "./lambda-image-candidates";
import { readWebsiteAnalyticsSettings, websiteAnalytics, websiteAnalyticsDbSecrets } from "./website-analytics";
import { WEBSITE_ANALYTICS_API_DOMAIN } from "./website-analytics-gateway";
import { websiteAnalyticsMonitoring } from "./website-analytics-monitoring";
import { readCloudflareCidrs } from "./cloudflare-cidrs";
import { readNentafDomains } from "./nentaf-domains";
import { bindSentryBackend, readSentryDeployment } from "./sentry-deployment";

function getOptionalContextValue(stack: cdk.Stack, key: string): string | undefined {
  const value = stack.node.tryGetContext(key);
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmedValue = value.trim();
  return trimmedValue === "" ? undefined : trimmedValue;
}

export class ExpenseBudgetTrackerStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    const sentry = readSentryDeployment(process.env);
    const sentryBackend = bindSentryBackend(this, sentry.backend);
    const createLambdaImage = lambdaImageCode(sentry.backend);

    // --- Context parameters (domainName, certificateArn, region, natAmiId validated in bin/app.ts) ---
    const baseDomain = this.node.tryGetContext("domainName") as string;
    const alertEmail = this.node.tryGetContext("alertEmail") as string;
    const certificateArn = this.node.tryGetContext("certificateArn") as string;
    const githubRepo = this.node.tryGetContext("githubRepo") as string;
    const apiCertificateArn = this.node.tryGetContext("apiCertificateArn") as string | undefined;
    const mcpCertificateArn = getOptionalContextValue(this, "mcpCertificateArn");
    const demoEmailDostip = this.node.tryGetContext("demoEmailDostip") as string | undefined ?? "";
    const originSharedSecret = this.node.tryGetContext("originSharedSecret") as string | undefined ?? "";
    const nentaf = readNentafDomains(this, baseDomain, originSharedSecret);
    const resendApiKeySecretArn = getOptionalContextValue(this, "resendApiKeySecretArn");
    const resendSenderEmail = getOptionalContextValue(this, "resendSenderEmail");
    const natAmiId = this.node.tryGetContext("natAmiId") as string;
    const adminEmails = getOptionalContextValue(this, "adminEmails");
    if (adminEmails === undefined) {
      throw new Error("adminEmails is required: set it to the comma list of emails allowed into the admin app (CDK_ADMIN_EMAILS in CI)");
    }

    const appDomain = `app.${baseDomain}`;
    const authDomain = `auth.${baseDomain}`;
    const adminDomain = `admin.${baseDomain}`;

    // --- TLS Certificate (pre-created Cloudflare Origin Cert imported into ACM) ---
    const certificate = acm.Certificate.fromCertificateArn(
      this, "Certificate", certificateArn,
    );

    const edgeCidrs = readCloudflareCidrs();
    const net = networking(this, { natAmiId, cloudflareCidrs: edgeCidrs.v4 });
    const dbResult = database(this, { vpc: net.vpc, dbSg: net.dbSg });
    const sec = secrets(this);
    const analyticsSettings = readWebsiteAnalyticsSettings(this);
    const analyticsScope = nentaf?.apiDomain === WEBSITE_ANALYTICS_API_DOMAIN
      ? new Construct(this, "WebsiteAnalytics")
      : undefined;
    if (analyticsScope === undefined && (analyticsSettings.enabled || analyticsSettings.retentionEnabled)) {
      throw new Error(`Website analytics requires ${WEBSITE_ANALYTICS_API_DOMAIN}`);
    }
    const analyticsDbSecrets = analyticsScope === undefined ? undefined : websiteAnalyticsDbSecrets(analyticsScope);
    const analytics = analyticsScope === undefined || analyticsDbSecrets === undefined ? undefined : websiteAnalytics(
      analyticsScope, {
        sentryEnvironment: sentryBackend.lambdaEnvironment,
        vpc: net.vpc,
        dbSecurityGroup: net.dbSg,
        dbHost: dbResult.db.dbInstanceEndpointAddress,
        dbSecrets: analyticsDbSecrets,
        settings: analyticsSettings,
        edgeCidrs: [...edgeCidrs.v4, ...edgeCidrs.v6],
      }, createLambdaImage,
    );
    const chatFiles = chatFilesBucket(this, {
      appOrigins: [appDomain, ...(nentaf === undefined ? [] : [nentaf.appDomain])].map((host) => `https://${host}`),
    });
    if (resendApiKeySecretArn === undefined) {
      throw new Error("resendApiKeySecretArn is required for Cognito email delivery");
    }
    if (resendSenderEmail === undefined) {
      throw new Error("resendSenderEmail is required for Cognito email delivery");
    }
    const senderKey = customEmailSenderKey(this, resendApiKeySecretArn);
    const images = lambdaImageCandidates(this, {
      sentryEnvironment: sentryBackend.lambdaEnvironment,
      vpc: net.vpc,
      lambdaSg: net.lambdaSg,
      db: dbResult.db,
      appDbSecret: dbResult.appDbSecret,
      workerDbSecret: dbResult.workerDbSecret,
      adminReaderDbSecret: dbResult.adminReaderDbSecret,
      chatFilesBucket: chatFiles.chatFilesBucket,
      customEmailSenderKey: senderKey,
      resendApiKeySecretArn,
      resendSenderEmail,
      baseDomain,
      nentaf,
    }, createLambdaImage);
    const authResult = auth(this, {
      preSignUpFn: images.signup,
      customEmailSenderFn: images.email,
      customEmailSenderKey: senderKey,
    });
    const comp = compute(this, {
      sentry,
      sentryBackendDsnSecret: sentryBackend.dsnSecret,
      vpc: net.vpc,
      ecsSg: net.ecsSg,
      db: dbResult.db,
      chatFilesBucket: chatFiles.chatFilesBucket,
      chatSandboxFn: images.sandbox,
      appDbSecret: dbResult.appDbSecret,
      authDbSecret: dbResult.authDbSecret,
      workerDbSecret: dbResult.workerDbSecret,
      adminReaderDbSecret: dbResult.adminReaderDbSecret,
      adminAnalyticsDbSecret: dbResult.adminAnalyticsDbSecret,
      analyticsDbSecrets,
      sessionEncryptionKeySecret: sec.sessionEncryptionKeySecret,
      openaiApiKeySecret: sec.openaiApiKeySecret,
      chatSandboxBridgeSecret: sec.chatSandboxBridgeSecret,
      userPoolId: authResult.userPool.userPoolId,
      userPoolArn: authResult.userPool.userPoolArn,
      userPoolClientId: authResult.userPoolClient.userPoolClientId,
      localizedClientIdsJson: authResult.localizedClientIdsJson,
      appDomain,
      authDomain,
      adminDomain,
      nentaf,
      adminEmails,
      demoEmailDostip,
      demoPasswordSecret: demoEmailDostip !== "" ? sec.demoPasswordSecret : null,
    });
    const ing = ingress(this, {
      vpc: net.vpc,
      albSg: net.albSg,
      certificate,
      webService: comp.webService,
      authService: comp.authService,
      adminService: comp.adminService,
      baseDomain,
      appDomain,
      authDomain,
      adminDomain,
      originSharedSecret,
      nentaf: comp.nentaf,
    });

    const fx = fxFetcher(this, {
      fxFetcherFn: images.fx,
    });
    const api = apiGateway(this, {
      authorizerFn: images.authorizer,
      sqlApiFn: images.api,
      baseDomain,
      apiCertificateArn,
      nentaf,
      websiteAnalytics: analytics === undefined
        ? undefined : { collector: analytics.collector, edgeCidrs, enabled: analyticsSettings.enabled },
    });
    const mcp = mcpGateway(this, {
      mcpFn: images.mcp,
      baseDomain,
      mcpCertificateArn,
      nentaf,
    });
    const mon = monitoring(this, {
      alertEmail,
      alb: ing.alb,
      webTargetGroup: ing.webTargetGroup,
      nentafTargetGroups: ing.nentafTargetGroups,
      webLogGroup: comp.webLogGroup,
      authLogGroup: comp.authLogGroup,
      webAclName: ing.webAclName,
      webService: comp.webService,
      cluster: comp.cluster,
      db: dbResult.db,
      fxFetcher: fx.fxFetcher,
      restApi: api.restApi,
      authorizerFn: api.authorizerFn,
      sqlApiFn: api.sqlApiFn,
      mcpHttpApi: mcp.httpApi,
      mcpFn: mcp.mcpFn,
      chatSandboxFn: images.sandbox,
      customEmailSenderFn: images.email,
    });
    if (analyticsScope !== undefined && analytics !== undefined) {
      if (api.analyticsAccessLog === undefined) throw new Error("Website analytics access log was not provisioned");
      websiteAnalyticsMonitoring(analyticsScope, analytics, api.analyticsAccessLog, analyticsSettings.retentionEnabled, mon.alertTopic);
    }
    ciCd(this, {
      stackId: this.stackId,
      webService: comp.webService,
      migrateTaskDef: comp.migrateTaskDef,
      cluster: comp.cluster,
      fxFetcher: fx.fxFetcher,
      githubRepo,
    });
    backupPlan(this, { db: dbResult.db });
    outputs(this, {
      appDomain,
      alb: ing.alb,
      db: dbResult.db,
      appDbSecret: dbResult.appDbSecret,
      userPool: authResult.userPool,
      alertTopic: mon.alertTopic,
      accessLogsBucket: ing.accessLogsBucket,
      chatFilesBucket: chatFiles.chatFilesBucket,
      cluster: comp.cluster,
      webService: comp.webService,
      migrateTaskDef: comp.migrateTaskDef,
      migrateSg: net.migrateSg,
      fxFetcher: fx.fxFetcher,
      restApi: api.restApi,
      authorizerFn: api.authorizerFn,
      sqlApiFn: api.sqlApiFn,
      mcpHttpApi: mcp.httpApi,
      mcpFn: mcp.mcpFn,
      adminReaderFn: images["admin-reader"],
      mcpCustomDomainTarget: mcp.customDomainTarget,
      mcpUrl: `https://mcp.${baseDomain}/mcp`,
    });
  }
}
