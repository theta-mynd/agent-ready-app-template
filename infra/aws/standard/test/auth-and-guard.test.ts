import { App, AspectPriority, Aspects, Stack } from 'aws-cdk-lib';
import { Match } from 'aws-cdk-lib/assertions';
import { ContainerImage, FargateTaskDefinition } from 'aws-cdk-lib/aws-ecs';
import { describe, expect, it, vi } from 'vitest';
import { markStackEnvironment, PasswordLoginGuard } from '../lib/password-login-guard.ts';
import { cdkJsonContext, createdAfter, exampleDomain, resources, synth, violations } from './synth.ts';

vi.setConfig({ testTimeout: 20_000 });

describe('Cognito auth hardening, custom domain ordering, and PasswordLoginGuard', () => {
  it('enforces Cognito Essentials, MFA required, Passkey UV/multi-factor, and restricted ExplicitAuthFlows', () => {
    const { stacks } = synth({ env: 'dev' });

    stacks.AgentReadyAppDevAuth.hasResourceProperties('AWS::Cognito::UserPool', {
      UserPoolTier: 'ESSENTIALS',
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: 'ON',
      EnabledMfas: ['SOFTWARE_TOKEN_MFA'],
      Policies: Match.objectLike({
        SignInPolicy: { AllowedFirstAuthFactors: ['PASSWORD', 'WEB_AUTHN'] },
      }),
      WebAuthnUserVerification: 'required',
      WebAuthnFactorConfiguration: 'MULTI_FACTOR_WITH_USER_VERIFICATION',
    });

    // Without custom domain, AuthStack creates a prefix domain
    stacks.AgentReadyAppDevAuth.resourceCountIs('AWS::Cognito::UserPoolDomain', 1);

    // App Client restricts ExplicitAuthFlows strictly to ALLOW_USER_AUTH + ALLOW_REFRESH_TOKEN_AUTH
    stacks.AgentReadyAppDevService.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: true,
      ExplicitAuthFlows: ['ALLOW_USER_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH'],
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: ['openid', 'profile', 'email', 'aws.cognito.signin.user.admin'],
    });
    const [[, devClient]] = resources(stacks.AgentReadyAppDevService, 'AWS::Cognito::UserPoolClient');
    expect(devClient.Properties.CallbackURLs).toHaveLength(3);
    expect(JSON.stringify(devClient.Properties.CallbackURLs[0])).toContain('/api/auth/callback/cognito');
    expect(JSON.stringify(devClient.Properties.CallbackURLs[1])).toContain('/account/passkey');
    expect(JSON.stringify(devClient.Properties.CallbackURLs[2])).toContain('/account/passkey/callback');
    stacks.AgentReadyAppDevService.hasResourceProperties('AWS::Cognito::ManagedLoginBranding', {
      Settings: { categories: { global: { colorSchemeMode: 'DYNAMIC' } } },
    });
  });

  it('orders Cognito custom domain after parent Route 53 alias and AppTaskDef after auth alias in prod', () => {
    const { stacks } = synth({ env: 'prod', ...exampleDomain });

    // With custom domain, AuthStack does NOT create a prefix domain
    stacks.AgentReadyAppProdAuth.resourceCountIs('AWS::Cognito::UserPoolDomain', 0);

    const service = stacks.AgentReadyAppProdService;
    const [[cognitoDomainId]] = resources(service, 'AWS::Cognito::UserPoolDomain');
    const records = resources(service, 'AWS::Route53::RecordSet');
    const parentAliasId = records.find(
      ([, r]) => r.Properties.Name === 'app.example.com.' && r.Properties.Type === 'A',
    )?.[0];
    const authAliasId = records.find(
      ([, r]) => r.Properties.Name === 'auth.app.example.com.' && r.Properties.Type === 'A',
    )?.[0];
    const appTaskDefId = resources(service, 'AWS::ECS::TaskDefinition').find(
      ([, r]) => r.Properties.Family === 'agent-ready-app-prod-app',
    )?.[0];

    expect(parentAliasId).toBeDefined();
    expect(authAliasId).toBeDefined();
    expect(appTaskDefId).toBeDefined();

    // Cognito custom domain depends on parent app A record; AppTaskDef depends on auth.<domain> alias
    expect(createdAfter(service, cognitoDomainId).has(parentAliasId as string)).toBe(true);
    expect(createdAfter(service, appTaskDefId as string).has(authAliasId as string)).toBe(true);

    service.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      AllowedOAuthScopes: ['openid', 'profile', 'email', 'aws.cognito.signin.user.admin'],
      CallbackURLs: [
        'https://app.example.com/api/auth/callback/cognito',
        'https://app.example.com/account/passkey',
        'https://app.example.com/account/passkey/callback',
      ],
    });
  });

  it('rejects prod synthesis when custom domain is omitted', () => {
    expect(() => synth({ env: 'prod' })).toThrow(/prod requires a custom domain/);
  });

  it('rejects prod synthesis when enableE2ePasswordAuth=true', () => {
    expect(() => synth({ env: 'prod', ...exampleDomain, enableE2ePasswordAuth: 'true' })).toThrow(
      /ENABLE_E2E_PASSWORD_AUTH=true is permitted only in dev/,
    );
  });

  it('permits explicit opt-in enableE2ePasswordAuth=true in dev while keeping false as default', () => {
    const devDefault = synth({ env: 'dev' });
    expect(violations(devDefault.report)).toEqual([]);

    const devOptIn = synth({ env: 'dev', enableE2ePasswordAuth: 'true' });
    expect(violations(devOptIn.report)).toEqual([]);

    const appTask = resources(devOptIn.stacks.AgentReadyAppDevService, 'AWS::ECS::TaskDefinition').find(
      ([, r]) => r.Properties.Family === 'agent-ready-app-dev-app',
    )?.[1];
    const envMap = Object.fromEntries(
      appTask?.Properties.ContainerDefinitions[0].Environment.map((e: { Name: string; Value: unknown }) => [
        e.Name,
        e.Value,
      ]),
    );
    expect(envMap.ENABLE_E2E_PASSWORD_AUTH).toBe('true');
  });

  it('PasswordLoginGuard Aspect fails synthesis if ENABLE_E2E_PASSWORD_AUTH=true is manually added to a prod stack', () => {
    const app = new App({ context: cdkJsonContext });
    const stack = new Stack(app, 'ProdBypassTest');
    markStackEnvironment(stack, 'prod');

    const td = new FargateTaskDefinition(stack, 'BadTask');
    td.addContainer('app', {
      image: ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest'),
      environment: {
        APP_STAGE: 'dev',
        ENABLE_E2E_PASSWORD_AUTH: 'true',
      },
    });

    Aspects.of(app).add(new PasswordLoginGuard(), { priority: AspectPriority.READONLY });
    expect(() => app.synth()).toThrow(/ENABLE_E2E_PASSWORD_AUTH="true" is permitted only in dev/);
  });

  it('PasswordLoginGuard Aspect fails synthesis if ENABLE_MOCK_SCREENS is enabled outside dev', () => {
    const synthWith = (envName: string, environment: Record<string, string>) => {
      const app = new App({ context: cdkJsonContext });
      const stack = new Stack(app, 'MockScreensTest');
      markStackEnvironment(stack, envName);
      new FargateTaskDefinition(stack, 'Task').addContainer('app', {
        image: ContainerImage.fromRegistry('public.ecr.aws/docker/library/busybox:latest'),
        environment: { ENABLE_E2E_PASSWORD_AUTH: 'false', ...environment },
      });
      Aspects.of(app).add(new PasswordLoginGuard(), { priority: AspectPriority.READONLY });
      return () => app.synth();
    };

    expect(synthWith('prod', { APP_STAGE: 'prod', ENABLE_MOCK_SCREENS: 'true' })).toThrow(
      /ENABLE_MOCK_SCREENS="true" is permitted only in dev/,
    );
    expect(synthWith('prod', { APP_STAGE: 'dev', ENABLE_MOCK_SCREENS: '1' })).toThrow(
      /ENABLE_MOCK_SCREENS="1" is permitted only in dev/,
    );
    expect(synthWith('dev', { APP_STAGE: 'prod', ENABLE_MOCK_SCREENS: 'true' })).toThrow(
      /ENABLE_MOCK_SCREENS="true" is permitted only in dev/,
    );
    expect(synthWith('prod', { APP_STAGE: 'prod', ENABLE_MOCK_SCREENS: 'false' })).not.toThrow();
    expect(synthWith('dev', { APP_STAGE: 'dev', ENABLE_MOCK_SCREENS: 'true' })).not.toThrow();
  });
});
