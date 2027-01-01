import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it, vi } from 'vitest';
import { CLOUDFRONT_ORIGIN_FACING_TOKYO, EDGE_REGION, resolveConfig } from '../lib/config.ts';
import { REDACTED_HEADERS } from '../lib/constructs/web-acl.ts';
import { DB_BOOTSTRAP_SCRIPT } from '../lib/db-bootstrap-script.ts';
import { API_PORT, APP_HEALTH_PATH, APP_PORT, RDS_ROOT_CERT } from '../lib/service-stack.ts';
import { exampleDomain, type Resource, resourceCycles, resources, synth, violations } from './synth.ts';

vi.setConfig({ testTimeout: 20_000 });

describe('AWS Standard CDK stacks (dev & prod)', () => {
  it('synthesizes dev with zero cdk-nag violations and zero resource cycles', () => {
    const { stacks, regions, report } = synth({ env: 'dev' });

    expect(violations(report)).toEqual([]);
    expect(Object.keys(stacks).sort()).toEqual(
      [
        'AgentReadyAppDevAuth',
        'AgentReadyAppDevBudget',
        'AgentReadyAppDevData',
        'AgentReadyAppDevEdge',
        'AgentReadyAppDevNetwork',
        'AgentReadyAppDevService',
        // arat:module:cdk-test-dev-stacks
      ].sort(),
    );
    expect(regions.AgentReadyAppDevEdge).toBe(EDGE_REGION);
    expect(regions.AgentReadyAppDevService).toBe('ap-northeast-1');

    for (const template of Object.values(stacks)) {
      expect(resourceCycles(template)).toEqual([]);
    }
  });

  it('synthesizes prod with custom domain, zero cdk-nag violations, and HA sizing', () => {
    const { stacks, report } = synth({
      env: 'prod',
      ...exampleDomain,
      githubRepository: 'theta-mynd/agent-ready-app-template',
      budgetNotificationEmail: 'ops@example.com',
    });

    expect(violations(report)).toEqual([]);
    expect(Object.keys(stacks).sort()).toEqual(
      [
        'AgentReadyAppProdAuth',
        'AgentReadyAppProdBudget',
        'AgentReadyAppProdData',
        'AgentReadyAppProdEdge',
        'AgentReadyAppProdGithubOidc',
        'AgentReadyAppProdNetwork',
        'AgentReadyAppProdService',
        // arat:module:cdk-test-prod-stacks
      ].sort(),
    );

    for (const template of Object.values(stacks)) {
      expect(resourceCycles(template)).toEqual([]);
    }

    // Prod Network: 2 NAT Gateways + S3 Gateway Endpoint + VPC Flow Logs
    stacks.AgentReadyAppProdNetwork.resourceCountIs('AWS::EC2::NatGateway', 2);
    // Optional modules may add free gateway endpoints, but no interface endpoint, which has an hourly charge.
    const network = stacks.AgentReadyAppProdNetwork;
    network.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      ServiceName: { 'Fn::Join': ['', ['com.amazonaws.', Match.anyValue(), '.s3']] },
      VpcEndpointType: 'Gateway',
    });
    network.resourcePropertiesCountIs('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Interface' }, 0);
    stacks.AgentReadyAppProdNetwork.resourceCountIs('AWS::EC2::FlowLog', 1);

    // Prod Data: Aurora PG 18 Serverless v2 (0.5..8 ACU, writer + reader, deletionProtection, rds.force_ssl=1)
    stacks.AgentReadyAppProdData.hasResourceProperties('AWS::RDS::DBCluster', {
      Engine: 'aurora-postgresql',
      DatabaseName: 'app',
      DeletionProtection: true,
      StorageEncrypted: true,
      EnableIAMDatabaseAuthentication: true,
      ServerlessV2ScalingConfiguration: { MinCapacity: 0.5, MaxCapacity: 8 },
    });
    stacks.AgentReadyAppProdData.resourceCountIs('AWS::RDS::DBInstance', 2);
    stacks.AgentReadyAppProdData.hasResourceProperties('AWS::RDS::DBClusterParameterGroup', {
      Parameters: Match.objectLike({ 'rds.force_ssl': '1' }),
    });

    // Prod Edge (us-east-1): WAF with cookie & authorization redaction + 2 ACM certificates
    stacks.AgentReadyAppProdEdge.resourceCountIs('AWS::CertificateManager::Certificate', 2);
    stacks.AgentReadyAppProdEdge.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'CLOUDFRONT',
      DataProtectionConfig: {
        DataProtections: [
          {
            Action: 'SUBSTITUTION',
            Field: { FieldType: 'SINGLE_HEADER', FieldKeys: [...REDACTED_HEADERS] },
          },
        ],
      },
    });
    stacks.AgentReadyAppProdEdge.hasResourceProperties('AWS::WAFv2::LoggingConfiguration', {
      RedactedFields: [{ SingleHeader: { Name: 'cookie' } }, { SingleHeader: { Name: 'authorization' } }],
    });
    const [[, prodWebAcl]] = resources(stacks.AgentReadyAppProdEdge, 'AWS::WAFv2::WebACL');
    const prodRules = prodWebAcl.Properties.Rules as {
      Name: string;
      Action?: Record<string, unknown>;
      Statement: {
        ManagedRuleGroupStatement?: {
          RuleActionOverrides?: { Name: string; ActionToUse: Record<string, unknown> }[];
        };
        SizeConstraintStatement?: Record<string, unknown>;
      };
    }[];
    const commonRule = prodRules.find((r) => r.Name === 'AWSManagedRulesCommonRuleSet');
    expect(commonRule?.Statement.ManagedRuleGroupStatement?.RuleActionOverrides).toEqual([
      { Name: 'SizeRestrictions_BODY', ActionToUse: { Count: {} } },
    ]);
    const sizeRule = prodRules.find((r) => r.Name === 'MaxRequestBodySize');
    expect(sizeRule?.Action).toEqual({ Block: {} });
    expect(sizeRule?.Statement.SizeConstraintStatement).toEqual({
      FieldToMatch: { Body: { OversizeHandling: 'MATCH' } },
      ComparisonOperator: 'GT',
      Size: 16_384,
      TextTransformations: [{ Priority: 0, Type: 'NONE' }],
    });
    expect(prodWebAcl.Properties.AssociationConfig).toBeUndefined();

    // Prod Service: HTTPS listener on Internal ALB (TLS 1.3) + CloudFront TLS 1.2+
    stacks.AgentReadyAppProdService.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internal',
    });
    stacks.AgentReadyAppProdService.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Protocol: 'HTTPS',
      SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-Res-2021-06',
    });

    // Prod Budget: $350 monthly limit with 3 email threshold notifications (50%, 75%, 100%)
    stacks.AgentReadyAppProdBudget.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({
        BudgetLimit: { Amount: 350, Unit: 'USD' },
        BudgetType: 'COST',
        TimeUnit: 'MONTHLY',
      }),
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({ Notification: Match.objectLike({ Threshold: 50 }) }),
        Match.objectLike({ Notification: Match.objectLike({ Threshold: 75 }) }),
        Match.objectLike({ Notification: Match.objectLike({ Threshold: 100 }) }),
      ]),
    });
  });

  it('configures dev Aurora scale-to-zero, 4 DB role secrets, and 2 immutable ECR repos', () => {
    const { stacks } = synth({ env: 'dev' });
    const data = stacks.AgentReadyAppDevData;

    data.hasResourceProperties('AWS::RDS::DBCluster', {
      ServerlessV2ScalingConfiguration: { MinCapacity: 0, MaxCapacity: 2 },
      DeletionProtection: false,
    });
    data.resourceCountIs('AWS::RDS::DBInstance', 1);

    const secretNames = resources(data, 'AWS::SecretsManager::Secret')
      .map(([, r]) => r.Properties.Name)
      .sort();
    expect(secretNames).toEqual([
      'agent-ready-app-dev/db/app_user',
      'agent-ready-app-dev/db/auth_user',
      'agent-ready-app-dev/db/master',
      'agent-ready-app-dev/db/migrator',
    ]);

    const repos = resources(data, 'AWS::ECR::Repository');
    expect(repos).toHaveLength(2);
    for (const [, repo] of repos) {
      expect(repo.Properties.ImageTagMutability).toBe('IMMUTABLE');
      expect(repo.Properties.ImageScanningConfiguration).toEqual({ ScanOnPush: true });
    }
  });

  it('matches real apps/web and apps/api env var contracts, Service Connect, and security group isolation', () => {
    // Passed explicitly so that a project can set `autoCreatePersonalTenant: false` in `lib/config.ts` or `cdk.json`.
    const { stacks } = synth({ env: 'dev', imageTag: 'abc1234', autoCreatePersonalTenant: 'true' });
    const service = stacks.AgentReadyAppDevService;

    // Internal ALB accepts ingress exclusively from CloudFront managed prefix list by default
    service.hasResourceProperties('AWS::EC2::SecurityGroupIngress', {
      SourcePrefixListId: CLOUDFRONT_ORIGIN_FACING_TOKYO,
      FromPort: 80,
      ToPort: 80,
      Description: 'From CloudFront VPC Origin',
    });

    // ALB target group checks real apps/web health endpoint on port 8080
    service.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      Port: APP_PORT,
      HealthCheckPath: APP_HEALTH_PATH,
    });

    // Inspect all 4 Fargate ARM64 task definitions
    const taskDefs: Record<string, Resource['Properties']> = Object.fromEntries(
      resources(service, 'AWS::ECS::TaskDefinition').map(([, r]) => [String(r.Properties.Family), r.Properties]),
    );
    expect(Object.keys(taskDefs).sort()).toEqual([
      'agent-ready-app-dev-api',
      'agent-ready-app-dev-api-migrate',
      'agent-ready-app-dev-app',
      'agent-ready-app-dev-db-bootstrap',
    ]);

    for (const td of Object.values(taskDefs)) {
      expect(td.RuntimePlatform).toEqual({ CpuArchitecture: 'ARM64', OperatingSystemFamily: 'LINUX' });
      expect(td.ContainerDefinitions[0].ReadonlyRootFilesystem).toBe(true);
    }

    const appContainer = taskDefs['agent-ready-app-dev-app'].ContainerDefinitions[0];
    const appEnv = Object.fromEntries(
      appContainer.Environment.map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]),
    );
    const appSecretNames = appContainer.Secrets.map((s: { Name: string }) => s.Name).sort();
    expect(appEnv.ARCHITECTURE_VARIANT).toBe('standard');
    expect(appEnv.API_BASE_URL).toBe(`http://api:${API_PORT}`);
    expect(appEnv.PORT).toBe(String(APP_PORT));
    expect(appEnv.AUTH_ACCESS_MODE).toBe('allowlist');
    expect(appEnv.ENABLE_E2E_PASSWORD_AUTH).toBe('false');
    expect(appEnv.COGNITO_PASSKEY_MANAGEMENT_ENABLED).toBe('true');
    expect(appEnv.PGSSLROOTCERT).toBe(RDS_ROOT_CERT);
    expect(appEnv.ADDRESS_HEADER).toBe('x-client-ip');
    expect(appEnv.HOST_HEADER).toBe('x-viewer-host');
    expect(appEnv.PROTOCOL_HEADER).toBe('x-viewer-proto');
    expect(appSecretNames).toEqual([
      'BETTER_AUTH_SECRET',
      'COGNITO_CLIENT_SECRET',
      'INTERNAL_API_JWT_SECRET',
      'PGPASSWORD',
    ]);

    const apiContainer = taskDefs['agent-ready-app-dev-api'].ContainerDefinitions[0];
    const apiEnv = Object.fromEntries(
      apiContainer.Environment.map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]),
    );
    const apiSecretNames = apiContainer.Secrets.map((s: { Name: string }) => s.Name).sort();
    expect(apiEnv.AUTO_CREATE_PERSONAL_TENANT).toBe('true');
    expect(apiSecretNames).toEqual(['DATABASE_URL', 'INTERNAL_API_JWT_SECRET']);

    const migrateContainer = taskDefs['agent-ready-app-dev-api-migrate'].ContainerDefinitions[0];
    expect(migrateContainer.Command).toEqual(['--migrate-only']);
    expect(migrateContainer.Secrets.map((s: { Name: string }) => s.Name)).toEqual(['DATABASE_URL']);

    // API ECS service is NOT attached to ALB and exposes Service Connect DNS name `api`
    const ecsServices = Object.fromEntries(
      resources(service, 'AWS::ECS::Service').map(([, r]) => [r.Properties.ServiceName, r.Properties]),
    );
    expect(ecsServices.api.LoadBalancers ?? []).toEqual([]);
    expect(ecsServices.api.ServiceConnectConfiguration.Services[0]).toMatchObject({
      PortName: 'api',
      ClientAliases: [{ DnsName: 'api', Port: API_PORT }],
    });
    expect(ecsServices.app.LoadBalancers).toHaveLength(1);
    expect(ecsServices.app.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp).toBe('DISABLED');
    expect(ecsServices.api.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp).toBe('DISABLED');

    // Three DB ingress rules on port 5432 (App, Api, Job)
    const dbIngress = resources(service, 'AWS::EC2::SecurityGroupIngress').filter(
      ([, r]) => r.Properties.FromPort === 5432 && r.Properties.ToPort === 5432,
    );
    expect(dbIngress).toHaveLength(3);
  });

  it('propagates autoCreatePersonalTenant=false to the api task definition and rejects invalid values', () => {
    const { stacks, report } = synth({ env: 'dev', autoCreatePersonalTenant: 'false' });
    expect(violations(report)).toEqual([]);
    const service = stacks.AgentReadyAppDevService;
    const taskDefs: Record<string, Resource['Properties']> = Object.fromEntries(
      resources(service, 'AWS::ECS::TaskDefinition').map(([, r]) => [String(r.Properties.Family), r.Properties]),
    );
    const apiTask = taskDefs['agent-ready-app-dev-api'];
    const apiEnv = Object.fromEntries(
      apiTask.ContainerDefinitions[0].Environment.map((e: { Name: string; Value: unknown }) => [e.Name, e.Value]),
    );
    expect(apiEnv.AUTO_CREATE_PERSONAL_TENANT).toBe('false');

    expect(() => resolveConfig((key) => ({ env: 'dev', autoCreatePersonalTenant: 'maybe' })[key])).toThrow(
      /autoCreatePersonalTenant/,
    );
  });

  it('tightens ALB SG to CloudFront-VPCOrigins-Service-SG when cloudFrontOriginSecurityGroupId is provided', () => {
    const { stacks, report } = synth({ env: 'dev', cloudFrontOriginSecurityGroupId: 'sg-0123456789abcdef0' });
    expect(violations(report)).toEqual([]);
    stacks.AgentReadyAppDevService.hasResourceProperties('AWS::EC2::SecurityGroup', {
      GroupDescription: 'Internal ALB: ingress exclusively from CloudFront VPC Origin',
      SecurityGroupIngress: [
        Match.objectLike({
          SourceSecurityGroupId: 'sg-0123456789abcdef0',
          FromPort: 80,
          ToPort: 80,
        }),
      ],
    });
  });

  it('supports optional CloudFront Flat-Rate Pricing Plans (none, free, pro)', () => {
    const none = synth({ env: 'dev', flatRatePlan: 'none' });
    none.stacks.AgentReadyAppDevService.resourceCountIs('AWS::PricingPlanManager::Subscription', 0);

    const free = synth({ env: 'dev', flatRatePlan: 'free' });
    expect(violations(free.report)).toEqual([]);
    free.stacks.AgentReadyAppDevService.hasResourceProperties('AWS::PricingPlanManager::Subscription', {
      PlanFamily: 'CloudFront',
      PlanTier: 'FREE',
    });

    const pro = synth({ env: 'prod', ...exampleDomain, flatRatePlan: 'pro' });
    expect(violations(pro.report)).toEqual([]);
    pro.stacks.AgentReadyAppProdService.hasResourceProperties('AWS::PricingPlanManager::Subscription', {
      PlanFamily: 'CloudFront',
      PlanTier: 'PRO',
    });
  });

  it('omits GithubOidcStack for placeholder repository and creates environment-pinned role for real repo', () => {
    const withoutRepo = synth({ env: 'dev' });
    expect(withoutRepo.stacks.AgentReadyAppDevGithubOidc).toBeUndefined();

    const withRepo = synth({
      env: 'dev',
      githubRepository: 'theta-mynd/agent-ready-app-template',
      githubRepositoryId: 'theta-mynd@12345/agent-ready-app-template@67890',
    });
    expect(violations(withRepo.report)).toEqual([]);
    withRepo.stacks.AgentReadyAppDevGithubOidc.hasResourceProperties('AWS::IAM::Role', {
      RoleName: 'agent-ready-app-dev-github-deploy',
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:theta-mynd@12345/agent-ready-app-template@67890:environment:dev',
              },
            },
          }),
        ],
      },
    });
  });

  it('includes idempotent role, schema, and verify-full URL sync logic in DB_BOOTSTRAP_SCRIPT', () => {
    expect(DB_BOOTSTRAP_SCRIPT).toContain('NOBYPASSRLS');
    expect(DB_BOOTSTRAP_SCRIPT).toContain('CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION migrator');
    expect(DB_BOOTSTRAP_SCRIPT).toContain('CREATE SCHEMA IF NOT EXISTS app AUTHORIZATION migrator');
    expect(DB_BOOTSTRAP_SCRIPT).toContain('sslmode=verify-full&sslrootcert=');
    expect(DB_BOOTSTRAP_SCRIPT).toContain('secretsmanager.PutSecretValue');
  });

  it('hashes notification settings into BudgetName so adding or changing email replaces cleanly', () => {
    const budgetNameOf = (ctx: Record<string, string>) => {
      const { stacks, report } = synth({ env: 'dev', ...ctx });
      expect(violations(report)).toEqual([]);
      const [[, res]] = resources(stacks.AgentReadyAppDevBudget, 'AWS::Budgets::Budget');
      return (res.Properties.Budget as { BudgetName: string }).BudgetName;
    };

    const withoutEmail = budgetNameOf({});
    const withoutEmailAgain = budgetNameOf({});
    const higherLimit = budgetNameOf({ budgetAmountUsd: '200' });
    const withEmailA = budgetNameOf({ budgetNotificationEmail: 'alerts-a@example.com' });
    const withEmailB = budgetNameOf({ budgetNotificationEmail: 'alerts-b@example.com' });

    expect(withoutEmail).toMatch(/^agent-ready-app-dev-monthly-cost-[0-9a-f]{8}$/);
    expect(withoutEmailAgain).toBe(withoutEmail);
    expect(higherLimit).toBe(withoutEmail);
    expect(withEmailA).toMatch(/^agent-ready-app-dev-monthly-cost-[0-9a-f]{8}$/);
    expect(withEmailA).not.toBe(withoutEmail);
    expect(withEmailB).not.toBe(withEmailA);
  });

  it('supports wafMaxBodyBytes overrides, AssociationConfig tiers, none, and rejects invalid values', () => {
    expect(() => synth({ env: 'dev', wafMaxBodyBytes: '-1' })).toThrow(/wafMaxBodyBytes/);
    expect(() => synth({ env: 'dev', wafMaxBodyBytes: '65537' })).toThrow(/65536/);
    expect(() => synth({ env: 'dev', wafMaxBodyBytes: 'abc' })).toThrow(/wafMaxBodyBytes/);

    const { stacks: tier32, report: report32 } = synth({ env: 'dev', wafMaxBodyBytes: '32768' });
    expect(violations(report32)).toEqual([]);
    const [[, acl32]] = resources(tier32.AgentReadyAppDevEdge, 'AWS::WAFv2::WebACL');
    expect(acl32.Properties.AssociationConfig).toEqual({
      RequestBody: { CLOUDFRONT: { DefaultSizeInspectionLimit: 'KB_32' } },
    });

    const { stacks: tier48, report: report48 } = synth({ env: 'dev', wafMaxBodyBytes: '32769' });
    expect(violations(report48)).toEqual([]);
    const [[, acl48]] = resources(tier48.AgentReadyAppDevEdge, 'AWS::WAFv2::WebACL');
    expect(acl48.Properties.AssociationConfig).toEqual({
      RequestBody: { CLOUDFRONT: { DefaultSizeInspectionLimit: 'KB_48' } },
    });

    const { stacks: tier64, report: report64 } = synth({ env: 'dev', wafMaxBodyBytes: '65536' });
    expect(violations(report64)).toEqual([]);
    const [[, acl64]] = resources(tier64.AgentReadyAppDevEdge, 'AWS::WAFv2::WebACL');
    expect(acl64.Properties.AssociationConfig).toEqual({
      RequestBody: { CLOUDFRONT: { DefaultSizeInspectionLimit: 'KB_64' } },
    });

    const { stacks: disabled, report: reportDisabled } = synth({ env: 'dev', wafMaxBodyBytes: 'none' });
    expect(violations(reportDisabled)).toEqual([]);
    const [[, disabledAcl]] = resources(disabled.AgentReadyAppDevEdge, 'AWS::WAFv2::WebACL');
    const disabledNames = (disabledAcl.Properties.Rules as { Name: string }[]).map((r) => r.Name);
    expect(disabledNames).not.toContain('MaxRequestBodySize');
    expect(disabledAcl.Properties.AssociationConfig).toBeUndefined();
  });

  it('rejects wafMaxBodyBytes above 16 KB on Flat-Rate free and pro plans', () => {
    for (const flatRatePlan of ['free', 'pro']) {
      const resolve = (wafMaxBodyBytes: string) => {
        const context: Record<string, string> = { env: 'dev', flatRatePlan, wafMaxBodyBytes };
        return resolveConfig((key) => context[key]);
      };
      expect(() => resolve('16385')).toThrow(/cannot exceed 16384 when flatRatePlan/);
      expect(resolve('16384').waf.maxBodyBytes).toBe(16_384);
      expect(resolve('none').waf.maxBodyBytes).toBeUndefined();
    }
  });
});
