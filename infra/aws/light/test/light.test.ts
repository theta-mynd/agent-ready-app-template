import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, AspectPriority, Aspects, Stack } from 'aws-cdk-lib';
import { Annotations, Match } from 'aws-cdk-lib/assertions';
import { CfnFunction, CfnWebFunctionRevision } from 'aws-cdk-lib/aws-lambda';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { describe, expect, it, vi } from 'vitest';
import { lightConfigs, PLACEHOLDER_REPOSITORY, resolveConfig } from '../lib/config.ts';
import { markStackEnvironment, PasswordLoginGuard } from '../lib/password-login-guard.ts';
import { createdAfter, exampleDomain, resourceCycles, resources, synth, violations } from './synth.ts';

vi.setConfig({ testTimeout: 20_000 });

const envOf = (vars: unknown) => vars as Record<string, unknown>;

describe('cdk-nag and CloudFormation validation across all modes', () => {
  it.each([
    ['dev default (wafMode=none)', {}],
    ['dev wafMode=flat-rate-free', { wafMode: 'flat-rate-free' }],
    ['dev wafMode=pay-as-you-go', { wafMode: 'pay-as-you-go', allowedCountries: 'JP,US' }],
    ['dev with custom domain', { ...exampleDomain }],
    ['dev with Google OAuth + E2E password auth', { enableGoogleOAuth: 'true', enableE2ePasswordAuth: 'true' }],
    [
      'dev with GitHub OIDC + explicit account',
      {
        account: '123456789012',
        codeKey: 'app/0123abc.zip',
        githubRepository: 'theta-mynd/agent-ready-app-template',
      },
    ],
    ['prod default (wafMode=none)', { env: 'prod' }],
    [
      'prod flat-rate-free + custom domain + GitHub OIDC + budget email',
      {
        env: 'prod',
        wafMode: 'flat-rate-free',
        ...exampleDomain,
        githubRepository: 'theta-mynd/agent-ready-app-template',
        budgetAlertEmail: 'ops@example.com',
      },
    ],
    [
      'prod pay-as-you-go + custom domain + Google OAuth',
      {
        env: 'prod',
        wafMode: 'pay-as-you-go',
        allowedCountries: 'JP',
        ...exampleDomain,
        enableGoogleOAuth: 'true',
      },
    ],
  ])('%s: produces zero unacknowledged violations and zero circular dependencies', (_, context) => {
    const result = synth(context);
    expect(violations(result.report)).toEqual([]);
    for (const [stackName, template] of Object.entries(result.stacks)) {
      expect(resourceCycles(template), `cycle found in ${stackName}`).toEqual([]);
    }
  });
});

describe('dev default (wafMode=none, no custom domain)', () => {
  const { stacks, regions } = synth({ codeKey: 'app/0123abc.zip' });
  const data = stacks.AgentReadyLightDevData;
  const auth = stacks.AgentReadyLightDevAuth;
  const web = stacks.AgentReadyLightDevWeb;
  const budget = stacks.AgentReadyLightDevBudget;

  it('creates Data, Auth, Web, and Budget stacks without Edge or GithubOidc', () => {
    expect(Object.keys(stacks).sort()).toEqual([
      // One name per line: `bun run init --name` rewrites these, and a short name must not change the layout.
      'AgentReadyLightDevAuth',
      'AgentReadyLightDevBudget',
      'AgentReadyLightDevData',
      'AgentReadyLightDevWeb',
    ]);
    expect(regions.AgentReadyLightDevData).toBe('ap-northeast-1');
    expect(regions.AgentReadyLightDevWeb).toBe('ap-northeast-1');

    // Zero always-on fixed-cost VPC/NAT/RDS/ECR resources
    for (const template of [data, web]) {
      for (const type of [
        'AWS::EC2::VPC',
        'AWS::EC2::NatGateway',
        'AWS::EC2::SecurityGroup',
        'AWS::RDS::DBCluster',
        'AWS::ECR::Repository',
      ]) {
        template.resourceCountIs(type, 0);
      }
    }
  });

  it('provisions Aurora DSQL with dev deletion settings and versioned S3 CodeBucket scoped to Lambda revisions', () => {
    const [[, cluster]] = resources(data, 'AWS::DSQL::Cluster');
    expect(cluster).toMatchObject({
      Properties: { DeletionProtectionEnabled: false },
      DeletionPolicy: 'Delete',
    });

    data.hasResourceProperties('AWS::S3::Bucket', {
      VersioningConfiguration: { Status: 'Enabled' },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] },
    });

    const [[, bucketPolicy]] = resources(data, 'AWS::S3::BucketPolicy');
    const lambdaStmt = (
      bucketPolicy.Properties.PolicyDocument.Statement as { Sid?: string; Principal?: unknown; Condition?: unknown }[]
    ).find((s) => s.Sid === 'AllowLambdaWebFunctionCodeAccess');
    expect(lambdaStmt?.Principal).toEqual({ Service: 'lambda.amazonaws.com' });
    expect(JSON.stringify(lambdaStmt?.Condition)).toContain(':web-function/agent-ready-light-dev-app/revision/*');
  });

  it('configures Cognito User Pool (Essentials, admin-only, MFA required: TOTP + Passkey) and Managed Login v2 prefix domain', () => {
    const [[, pool]] = resources(auth, 'AWS::Cognito::UserPool');
    expect(pool.Properties).toMatchObject({
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: 'ON',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      Policies: { SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] } },
      WebAuthnUserVerification: 'required',
      WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
      UserPoolTier: 'ESSENTIALS',
    });
    expect(pool.Properties).not.toHaveProperty('SmsConfiguration');
    auth.hasResourceProperties('AWS::Cognito::UserPoolDomain', { ManagedLoginVersion: 2 });
  });

  it('wires Cognito App Client, Secrets Manager ClientSecret, and SSM parameters with zero cycles without custom domain', () => {
    const [[, client]] = resources(web, 'AWS::Cognito::UserPoolClient');
    expect(client.Properties.GenerateSecret).toBe(true);
    expect(client.Properties.ExplicitAuthFlows).toEqual(['ALLOW_USER_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH']);
    expect(client.Properties.AllowedOAuthFlows).toEqual(['code']);
    expect(client.Properties.AllowedOAuthScopes).toEqual([
      'openid',
      'profile',
      'email',
      'aws.cognito.signin.user.admin',
    ]);
    expect(client.Properties.CallbackURLs).toHaveLength(3);
    expect(JSON.stringify(client.Properties.CallbackURLs[0])).toContain('/api/auth/callback/cognito');
    expect(JSON.stringify(client.Properties.CallbackURLs[1])).toContain('/account/passkey');
    expect(JSON.stringify(client.Properties.CallbackURLs[2])).toContain('/account/passkey/callback');
    expect(JSON.stringify(client.Properties.LogoutURLs)).toContain('/login');

    web.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      Settings: { categories: { global: { colorSchemeMode: 'DYNAMIC' } } },
    });

    const [[, clientSecret]] = resources(web, 'AWS::SecretsManager::Secret').filter(([id]) =>
      id.startsWith('CognitoClientSecret'),
    );
    expect(clientSecret.Properties.Name).toBe('agent-ready-light-dev/cognito-client-secret');
    expect(JSON.stringify(clientSecret.Properties.SecretString)).toContain('ClientSecret');

    const params = resources(web, 'AWS::SSM::Parameter');
    const paramNames = params.map(([, r]) => r.Properties.Name).sort();
    expect(paramNames).toEqual(['/agent-ready-light-dev/cognito-client-id', '/agent-ready-light-dev/origin']);

    // Verify WebRevision, WebEndpoint, and WebExecutionRole never depend on Distribution, CognitoAppClient, or SSM parameters
    const [[distributionId]] = resources(web, 'AWS::CloudFront::Distribution');
    const [[clientId]] = resources(web, 'AWS::Cognito::UserPoolClient');
    const [[revisionId, revision]] = resources(web, 'AWS::Lambda::WebFunctionRevision');
    const revisionDeps = createdAfter(web, revisionId);
    expect(revisionDeps.has(distributionId)).toBe(false);
    expect(revisionDeps.has(clientId)).toBe(false);

    const vars = envOf(revision.Properties.ServiceConfig.EnvironmentVariables);
    expect(vars).toMatchObject({
      NODE_ENV: 'production',
      ARCHITECTURE_VARIANT: 'light',
      APP_STAGE: 'dev',
      ENABLE_E2E_PASSWORD_AUTH: 'false',
      AUTH_ACCESS_MODE: 'allowlist',
      DATABASE_AUTH: 'dsql',
      ADDRESS_HEADER: 'x-client-ip',
      HOST_HEADER: 'x-viewer-host',
      PROTOCOL_HEADER: 'x-viewer-proto',
      ORIGIN_PARAMETER: '/agent-ready-light-dev/origin',
      COGNITO_CLIENT_ID_PARAMETER: '/agent-ready-light-dev/cognito-client-id',
      COGNITO_CLIENT_SECRET_ID: 'agent-ready-light-dev/cognito-client-secret',
      COGNITO_PASSKEY_MANAGEMENT_ENABLED: 'true',
    });
    expect(JSON.stringify(vars)).not.toMatch(/resolve:secretsmanager|SecretString/);
    expect(Object.keys(vars).filter((k) => k.startsWith('AWS_'))).toEqual([]);
  });

  it('locks Lambda Web Function endpoint exclusively to CloudFront OAC (Allow + explicit Deny)', () => {
    const [[distributionId]] = resources(web, 'AWS::CloudFront::Distribution');
    const [[, policy]] = resources(web, 'AWS::Lambda::ResourcePolicy');
    expect(policy.Properties.ResourceArn).toEqual({ 'Fn::GetAtt': ['WebFunction', 'FunctionArn'] });
    const [allow, deny] = policy.Properties.PolicyDocument.Statement;
    const endpointArn = { 'Fn::GetAtt': ['WebEndpoint', 'EndpointArn'] };

    expect(allow).toMatchObject({
      Effect: 'Allow',
      Principal: { Service: 'cloudfront.amazonaws.com' },
      Action: 'lambda:InvokeWebFunctionEndpoint',
      Resource: endpointArn,
    });
    expect(JSON.stringify(allow.Condition.StringEquals['aws:SourceArn'])).toContain(distributionId);

    expect(deny).toMatchObject({
      Effect: 'Deny',
      Principal: '*',
      Action: 'lambda:InvokeWebFunctionEndpoint',
      Resource: endpointArn,
    });
    expect(JSON.stringify(deny.Condition.StringNotEquals['aws:SourceArn'])).toContain(distributionId);

    web.hasResourceProperties('AWS::CloudFront::OriginAccessControl', {
      OriginAccessControlConfig: Match.objectLike({
        OriginAccessControlOriginType: 'lambda',
        SigningBehavior: 'always-amz-auth',
        SigningProtocol: 'sigv4',
      }),
    });

    const [[, dist]] = resources(web, 'AWS::CloudFront::Distribution');
    expect(dist.Properties.DistributionConfig).not.toHaveProperty('WebACLId');
    web.resourceCountIs('AWS::PricingPlanManager::Subscription', 0);
  });

  it('configures DbJob Lambda (ARM64 nodejs26.x outside VPC) with dsql:DbConnectAdmin and AWS Budget alerts', () => {
    const [[, job]] = resources(web, 'AWS::Lambda::Function');
    expect(job.Properties).toMatchObject({
      Runtime: 'nodejs26.x',
      Architectures: ['arm64'],
      Handler: 'job.handler',
      Code: { S3Key: 'app/0123abc.zip' },
    });
    expect(job.Properties).not.toHaveProperty('VpcConfig');
    expect(envOf(job.Properties.Environment.Variables)).toMatchObject({
      APP_STAGE: 'dev',
      JOB_ALLOW_SEED: 'false',
    });

    budget.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetName: Match.stringLikeRegexp('^agent-ready-light-dev-monthly-budget-[0-9a-f]{8}$'),
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
        BudgetLimit: { Amount: 10, Unit: 'USD' },
      }),
    });
    const [[, budgetRes]] = resources(budget, 'AWS::Budgets::Budget');
    const thresholds = (
      budgetRes.Properties.NotificationsWithSubscribers as { Notification: { Threshold: number } }[]
    ).map((n) => n.Notification.Threshold);
    expect(thresholds).toEqual([50, 80, 100]);
  });
});

describe('wafMode variants (flat-rate-free vs pay-as-you-go)', () => {
  it('flat-rate-free enforces <= 5 rules, zero Rule Groups, header redaction, and attaches PricingPlanManager Free Subscription', () => {
    const { stacks, regions } = synth({ wafMode: 'flat-rate-free', allowedCountries: 'JP' });
    const edge = stacks.AgentReadyLightDevEdge;
    const web = stacks.AgentReadyLightDevWeb;
    expect(regions.AgentReadyLightDevEdge).toBe('us-east-1');

    const [[, webAcl]] = resources(edge, 'AWS::WAFv2::WebACL');
    const rules = webAcl.Properties.Rules as { Name: string; Statement: Record<string, unknown> }[];
    expect(rules.length).toBeLessThanOrEqual(5);
    expect(rules.map((r) => r.Name)).toEqual(['RateLimitPerIp', 'AllowedCountriesOnly']);
    for (const rule of rules) {
      expect(rule.Statement).not.toHaveProperty('ManagedRuleGroupStatement');
      expect(rule.Statement).not.toHaveProperty('RuleGroupReferenceStatement');
    }
    expect(webAcl.Properties.AssociationConfig).toBeUndefined();

    // Dual-layer redaction of cookie and authorization
    expect(webAcl.Properties.DataProtectionConfig).toEqual({
      DataProtections: [
        { Action: 'SUBSTITUTION', Field: { FieldType: 'SINGLE_HEADER', FieldKeys: ['cookie', 'authorization'] } },
      ],
    });
    edge.hasResourceProperties('AWS::WAFv2::LoggingConfiguration', {
      RedactedFields: [{ SingleHeader: { Name: 'cookie' } }, { SingleHeader: { Name: 'authorization' } }],
    });

    web.hasResourceProperties('AWS::PricingPlanManager::Subscription', {
      PlanFamily: 'CloudFront',
      PlanTier: 'FREE',
      UsageLevel: 'DEFAULT',
    });
    const [[, sub]] = resources(web, 'AWS::PricingPlanManager::Subscription');
    expect(sub.Properties.ResourceArns).toHaveLength(2);
  });

  it('pay-as-you-go includes AWS Managed Rule Groups, overrides SizeRestrictions_BODY to Count, enforces MaxRequestBodySize, and omits PricingPlanManager Subscription', () => {
    const { stacks } = synth({ wafMode: 'pay-as-you-go' });
    const edge = stacks.AgentReadyLightDevEdge;
    const web = stacks.AgentReadyLightDevWeb;

    const [[, webAcl]] = resources(edge, 'AWS::WAFv2::WebACL');
    const rules = webAcl.Properties.Rules as {
      Name: string;
      Action?: Record<string, unknown>;
      Statement: {
        ManagedRuleGroupStatement?: {
          Name: string;
          RuleActionOverrides?: { Name: string; ActionToUse: Record<string, unknown> }[];
        };
        SizeConstraintStatement?: Record<string, unknown>;
      };
    }[];
    const names = rules.map((r) => r.Name);
    expect(names).toContain('AWSManagedRulesAmazonIpReputationList');
    expect(names).toContain('AWSManagedRulesCommonRuleSet');
    expect(names).toContain('AWSManagedRulesKnownBadInputsRuleSet');
    expect(names).toContain('RateLimitPerIp');
    expect(names).toContain('MaxRequestBodySize');

    const commonRule = rules.find((r) => r.Name === 'AWSManagedRulesCommonRuleSet');
    expect(commonRule?.Statement.ManagedRuleGroupStatement?.RuleActionOverrides).toEqual([
      { Name: 'SizeRestrictions_BODY', ActionToUse: { Count: {} } },
    ]);

    const sizeRule = rules.find((r) => r.Name === 'MaxRequestBodySize');
    expect(sizeRule?.Action).toEqual({ Block: {} });
    expect(sizeRule?.Statement.SizeConstraintStatement).toEqual({
      FieldToMatch: { Body: { OversizeHandling: 'MATCH' } },
      ComparisonOperator: 'GT',
      Size: 16_384,
      TextTransformations: [{ Priority: 0, Type: 'NONE' }],
    });
    expect(webAcl.Properties.AssociationConfig).toBeUndefined();
    web.resourceCountIs('AWS::PricingPlanManager::Subscription', 0);
  });

  it('supports wafMaxBodyBytes overrides, allows opt-in up to 16 KB on flat-rate-free, rejects > 16 KB on flat-rate-free, and allows none', () => {
    expect(() => synth({ wafMode: 'flat-rate-free', wafMaxBodyBytes: '16385' })).toThrow(/16384/);
    expect(() => synth({ wafMode: 'flat-rate-free', wafMaxBodyBytes: '32768' })).toThrow(/16384/);
    expect(() => synth({ wafMode: 'pay-as-you-go', wafMaxBodyBytes: '65537' })).toThrow(/65536/);
    expect(() => synth({ wafMode: 'pay-as-you-go', wafMaxBodyBytes: 'abc' })).toThrow(/wafMaxBodyBytes/);

    const { stacks: flatRateOptIn } = synth({ wafMode: 'flat-rate-free', wafMaxBodyBytes: '16384' });
    const [[, flatRateOptInAcl]] = resources(flatRateOptIn.AgentReadyLightDevEdge, 'AWS::WAFv2::WebACL');
    const flatRateOptInRules = flatRateOptInAcl.Properties.Rules as {
      Name: string;
      Statement: Record<string, unknown>;
    }[];
    expect(flatRateOptInRules.length).toBeLessThanOrEqual(5);
    expect(flatRateOptInRules.find((r) => r.Name === 'MaxRequestBodySize')?.Statement).toEqual({
      SizeConstraintStatement: {
        FieldToMatch: { Body: { OversizeHandling: 'MATCH' } },
        ComparisonOperator: 'GT',
        Size: 16_384,
        TextTransformations: [{ Priority: 0, Type: 'NONE' }],
      },
    });
    expect(flatRateOptInAcl.Properties.AssociationConfig).toBeUndefined();

    const { stacks: expanded } = synth({ wafMode: 'pay-as-you-go', wafMaxBodyBytes: '32768' });
    const [[, expandedAcl]] = resources(expanded.AgentReadyLightDevEdge, 'AWS::WAFv2::WebACL');
    expect(expandedAcl.Properties.AssociationConfig).toEqual({
      RequestBody: { CLOUDFRONT: { DefaultSizeInspectionLimit: 'KB_32' } },
    });

    const { stacks: disabled } = synth({ wafMode: 'pay-as-you-go', wafMaxBodyBytes: 'none' });
    const [[, disabledAcl]] = resources(disabled.AgentReadyLightDevEdge, 'AWS::WAFv2::WebACL');
    const disabledNames = (disabledAcl.Properties.Rules as { Name: string }[]).map((r) => r.Name);
    expect(disabledNames).not.toContain('MaxRequestBodySize');
    expect(disabledAcl.Properties.AssociationConfig).toBeUndefined();
  });
});

describe('custom domain, prod hardening, PasswordLoginGuard, and GitHub OIDC', () => {
  it('custom domain provisions us-east-1 certs, Route 53 A/AAAA aliases, and Cognito custom domain ordered after parent A record', () => {
    const { stacks } = synth({ env: 'prod', ...exampleDomain });
    const edge = stacks.AgentReadyLightProdEdge;
    const auth = stacks.AgentReadyLightProdAuth;
    const web = stacks.AgentReadyLightProdWeb;

    edge.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'app.example.com' });
    edge.hasResourceProperties('AWS::CertificateManager::Certificate', { DomainName: 'auth.app.example.com' });
    edge.resourceCountIs('AWS::WAFv2::WebACL', 0);
    auth.resourceCountIs('AWS::Cognito::UserPoolDomain', 0);

    web.hasResourceProperties('AWS::CloudFront::Distribution', {
      DistributionConfig: Match.objectLike({
        Aliases: ['app.example.com'],
        ViewerCertificate: Match.objectLike({ MinimumProtocolVersion: 'TLSv1.2_2021' }),
      }),
    });
    web.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'app.example.com.', Type: 'A' });
    web.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'app.example.com.', Type: 'AAAA' });
    web.hasResourceProperties('AWS::Route53::RecordSet', { Name: 'auth.app.example.com.', Type: 'A' });

    const [[aliasId]] = resources(web, 'AWS::Route53::RecordSet').filter(([id]) => id.startsWith('AliasRecord'));
    const [[cognitoDomainId]] = resources(web, 'AWS::Cognito::UserPoolDomain');
    expect(createdAfter(web, cognitoDomainId).has(aliasId)).toBe(true);

    web.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AllowedOAuthScopes: ['openid', 'profile', 'email', 'aws.cognito.signin.user.admin'],
      CallbackURLs: [
        'https://app.example.com/api/auth/callback/cognito',
        'https://app.example.com/account/passkey',
        'https://app.example.com/account/passkey/callback',
      ],
    });

    // Prod DSQL retains and enables deletion protection
    const [[, prodCluster]] = resources(stacks.AgentReadyLightProdData, 'AWS::DSQL::Cluster');
    expect(prodCluster).toMatchObject({
      Properties: { DeletionProtectionEnabled: true },
      DeletionPolicy: 'Retain',
    });

    // Prod WebEndpoint uses prod scaling limits
    web.hasResourceProperties('AWS::Lambda::WebFunctionEndpoint', {
      ScalingConfig: { MaxEnvironments: lightConfigs.prod.web.maxEnvironments },
      ThrottleConfig: { RateLimit: lightConfigs.prod.web.rateLimit },
    });
  });

  it('rejects enableE2ePasswordAuth in prod both in config resolution and via PasswordLoginGuard Aspect', () => {
    const ctx = (values: Record<string, unknown>) => (key: string) => values[key];
    expect(() => resolveConfig(ctx({ env: 'prod', enableE2ePasswordAuth: 'true' }))).toThrow(
      /enableE2ePasswordAuth cannot be enabled in 'prod'/,
    );

    const app = new App();
    const stack = new Stack(app, 'ProdGuardTest');
    markStackEnvironment(stack, 'prod');
    new CfnWebFunctionRevision(stack, 'BadRevision', {
      functionName: 'fn',
      buildConfig: {
        codeConfig: { s3Object: { bucket: 'b', key: 'app/a.zip' } },
        runtimeConfig: { runtime: 'nodejs26.x' },
      },
      serviceConfig: {
        executionRoleArn: 'arn:aws:iam::123456789012:role/r',
        environmentVariables: { ENABLE_E2E_PASSWORD_AUTH: 'true', APP_STAGE: 'prod' },
      },
    });
    new CfnFunction(stack, 'BadJob', {
      role: 'arn:aws:iam::123456789012:role/r',
      runtime: 'nodejs26.x',
      handler: 'job.handler',
      code: { s3Bucket: 'b', s3Key: 'app/a.zip' },
      environment: { variables: { JOB_ALLOW_SEED: 'true' } },
    });
    Aspects.of(app).add(new PasswordLoginGuard(), { priority: AspectPriority.READONLY });

    const annotations = Annotations.fromStack(stack);
    annotations.hasError('/ProdGuardTest/BadRevision', Match.stringLikeRegexp('ENABLE_E2E_PASSWORD_AUTH'));
    annotations.hasError('/ProdGuardTest/BadJob', Match.stringLikeRegexp('JOB_ALLOW_SEED'));
  });

  it('rejects ENABLE_MOCK_SCREENS outside dev stacks with a matching APP_STAGE via PasswordLoginGuard Aspect', () => {
    const app = new App();
    const revision = (stack: Stack, id: string, environmentVariables: Record<string, string>) =>
      new CfnWebFunctionRevision(stack, id, {
        functionName: 'fn',
        buildConfig: {
          codeConfig: { s3Object: { bucket: 'b', key: 'app/a.zip' } },
          runtimeConfig: { runtime: 'nodejs26.x' },
        },
        serviceConfig: {
          executionRoleArn: 'arn:aws:iam::123456789012:role/r',
          environmentVariables: { ENABLE_E2E_PASSWORD_AUTH: 'false', ...environmentVariables },
        },
      });

    const prod = new Stack(app, 'ProdMockTest');
    markStackEnvironment(prod, 'prod');
    revision(prod, 'MockOn', { ENABLE_MOCK_SCREENS: 'true', APP_STAGE: 'prod' });
    revision(prod, 'MockAnyValue', { ENABLE_MOCK_SCREENS: '1', APP_STAGE: 'prod' });
    revision(prod, 'MockOff', { ENABLE_MOCK_SCREENS: 'false', APP_STAGE: 'prod' });
    new CfnFunction(prod, 'MockJob', {
      role: 'arn:aws:iam::123456789012:role/r',
      runtime: 'nodejs26.x',
      handler: 'job.handler',
      code: { s3Bucket: 'b', s3Key: 'app/a.zip' },
      environment: { variables: { ENABLE_MOCK_SCREENS: 'true', APP_STAGE: 'prod' } },
    });

    const dev = new Stack(app, 'DevMockTest');
    markStackEnvironment(dev, 'dev');
    revision(dev, 'MockOn', { ENABLE_MOCK_SCREENS: 'true', APP_STAGE: 'dev' });
    revision(dev, 'MockStageMismatch', { ENABLE_MOCK_SCREENS: 'true', APP_STAGE: 'prod' });

    const unmarked = new Stack(app, 'UnmarkedMockTest');
    revision(unmarked, 'MockOn', { ENABLE_MOCK_SCREENS: 'true', APP_STAGE: 'dev' });

    Aspects.of(app).add(new PasswordLoginGuard(), { priority: AspectPriority.READONLY });

    const mockError = Match.stringLikeRegexp('ENABLE_MOCK_SCREENS');
    const prodAnnotations = Annotations.fromStack(prod);
    prodAnnotations.hasError('/ProdMockTest/MockOn', mockError);
    prodAnnotations.hasError('/ProdMockTest/MockAnyValue', mockError);
    prodAnnotations.hasNoError('/ProdMockTest/MockOff', Match.anyValue());
    prodAnnotations.hasError('/ProdMockTest/MockJob', mockError);

    const devAnnotations = Annotations.fromStack(dev);
    devAnnotations.hasNoError('/DevMockTest/MockOn', Match.anyValue());
    devAnnotations.hasError('/DevMockTest/MockStageMismatch', mockError);

    Annotations.fromStack(unmarked).hasError('/UnmarkedMockTest/MockOn', mockError);
  });

  it('skips GithubOidcStack on placeholder, rejects explicit synth of OIDC stack with placeholder, and supports repositoryId', () => {
    expect(synth().stacks).not.toHaveProperty('AgentReadyLightDevGithubOidc');
    expect(() =>
      synth({
        [BUNDLING_STACKS]: ['AgentReadyLightDevGithubOidc'],
      }),
    ).toThrow(new RegExp(PLACEHOLDER_REPOSITORY));

    const { stacks } = synth({
      githubRepository: 'theta-mynd/agent-ready-app-template',
      githubRepositoryId: 'theta-mynd@100/agent-ready-app-template@200',
    });
    const oidc = stacks.AgentReadyLightDevGithubOidc;
    oidc.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'agent-ready-light-dev-github-deploy',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:theta-mynd@100/agent-ready-app-template@200:environment:dev',
              },
            },
          }),
        ],
      },
    });
  });

  it('validates deploy-light.sh and env-names.ts inputs before touching AWS', () => {
    const deployScript = join(import.meta.dirname, '..', 'scripts', 'deploy-light.sh');
    const runDeploy = (phase: string, codeKey: string) =>
      spawnSync('bash', [deployScript, phase], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          STACK_PREFIX: 'AgentReadyLightDev',
          PREFIX: 'agent-ready-light-dev',
          CODE_KEY: codeKey,
        },
      });
    expect(runDeploy('migrations', 'other/x.zip')).toMatchObject({
      status: 2,
      stderr: expect.stringContaining('CODE_KEY'),
    });
    expect(runDeploy('migrations', 'app/../x.zip')).toMatchObject({
      status: 2,
      stderr: expect.stringContaining('traversal'),
    });
    expect(runDeploy('invalid', 'app/x.zip')).toMatchObject({ status: 2, stderr: expect.stringContaining('usage') });

    const deploySource = readFileSync(deployScript, 'utf8');
    expect(deploySource).toContain('AWS_MAX_ATTEMPTS=1 aws lambda invoke');
    expect(deploySource).toContain('--cli-read-timeout 330');

    const envNamesScript = join(import.meta.dirname, '..', 'scripts', 'env-names.ts');
    const runEnv = (...args: string[]) => spawnSync('bun', [envNamesScript, ...args], { encoding: 'utf8' });
    expect(runEnv('dev').stdout).toContain('STACK_PREFIX=AgentReadyLightDev\nPREFIX=agent-ready-light-dev\n');
    expect(runEnv('prod').stdout).toContain('STACK_PREFIX=AgentReadyLightProd\nPREFIX=agent-ready-light-prod\n');
    expect(runEnv('staging').status).toBe(2);
  });

  it('hashes notification settings into BudgetName so adding or changing email replaces cleanly', () => {
    const budgetNameOf = (ctx: Record<string, string>) => {
      const { stacks } = synth(ctx);
      const [[, res]] = resources(stacks.AgentReadyLightDevBudget, 'AWS::Budgets::Budget');
      return (res.Properties.Budget as { BudgetName: string }).BudgetName;
    };

    const withoutEmail = budgetNameOf({});
    const withoutEmailAgain = budgetNameOf({});
    const higherLimit = budgetNameOf({ budgetAmountUsd: '25' });
    const withEmailA = budgetNameOf({ budgetAlertEmail: 'alerts-a@example.com' });
    const withEmailB = budgetNameOf({ budgetAlertEmail: 'alerts-b@example.com' });

    expect(withoutEmail).toMatch(/^agent-ready-light-dev-monthly-budget-[0-9a-f]{8}$/);
    expect(withoutEmailAgain).toBe(withoutEmail);
    expect(higherLimit).toBe(withoutEmail);
    expect(withEmailA).toMatch(/^agent-ready-light-dev-monthly-budget-[0-9a-f]{8}$/);
    expect(withEmailA).not.toBe(withoutEmail);
    expect(withEmailB).not.toBe(withEmailA);
  });
});
