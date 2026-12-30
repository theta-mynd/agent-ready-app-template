import { type App, AspectPriority, Aspects, type Stack, Tags, Validations } from 'aws-cdk-lib';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { AwsSolutionsChecks } from 'cdk-nag';
import { AuthStack } from './auth-stack.ts';
import { BudgetStack } from './budget-stack.ts';
import { EDGE_REGION, isPlaceholderRepository, placeholderRepositoryError, resolveConfig } from './config.ts';
import { DataStack } from './data-stack.ts';
import { EdgeStack } from './edge-stack.ts';
import { GithubOidcStack } from './github-oidc-stack.ts';
import { NetworkStack } from './network-stack.ts';
import { markStackEnvironment, PasswordLoginGuard } from './password-login-guard.ts';
import { ServiceStack } from './service-stack.ts';
// arat:module:cdk-app-imports

/** Placeholder image tag used strictly for offline synth validation; deploys always pass a commit SHA. */
export const UNSET_IMAGE_TAG = 'unset';

/**
 * Assemble all AWS Standard multi-service architecture stacks:
 *   Network -> Data -> Edge (us-east-1) & Auth -> Service -> Budget (+ conditional GithubOidc)
 */
export function buildApp(app: App): App {
  const context = (key: string) => app.node.tryGetContext(key);
  const config = resolveConfig(context);
  const account = (context('account') as string | undefined) ?? process.env.CDK_DEFAULT_ACCOUNT;
  const env = { account, region: config.region };

  const network = new NetworkStack(app, `${config.stackPrefix}Network`, { env, config });
  const data = new DataStack(app, `${config.stackPrefix}Data`, { env, config, vpc: network.vpc });
  const edge = new EdgeStack(app, `${config.stackPrefix}Edge`, {
    env: { account, region: EDGE_REGION },
    config,
  });
  const auth = new AuthStack(app, `${config.stackPrefix}Auth`, { env, config });

  const serviceStackName = `${config.stackPrefix}Service`;
  const imageTag = (context('imageTag') as string | undefined) ?? UNSET_IMAGE_TAG;
  const jobImageTag = (context('jobImageTag') as string | undefined) ?? imageTag;
  // arat:module:cdk-app-constructs
  const service = new ServiceStack(app, serviceStackName, {
    env,
    config,
    vpc: network.vpc,
    data,
    auth,
    imageTag,
    jobImageTag,
    webAclArn: edge.webAclArn,
    viewerCertificate: edge.certificate,
    authCertificate: edge.authCertificate,
    // arat:module:cdk-service-props
  });

  const budget = new BudgetStack(app, `${config.stackPrefix}Budget`, { env, config });

  const githubOidcName = `${config.stackPrefix}GithubOidc`;
  const stacks: Stack[] = [network, data, edge, auth, service, budget];
  // arat:module:cdk-app-stacks
  if (!isPlaceholderRepository(config.github.repository)) {
    stacks.push(
      new GithubOidcStack(app, githubOidcName, {
        env,
        config,
        serviceStackName,
        existingProviderArn: context('githubOidcProviderArn') as string | undefined,
      }),
    );
  } else if ((app.node.tryGetContext(BUNDLING_STACKS) as string[] | undefined)?.includes(githubOidcName)) {
    throw placeholderRepositoryError(githubOidcName);
  }

  for (const stack of stacks) {
    Tags.of(stack).add('Project', config.prefix);
    markStackEnvironment(stack, config.envName);
  }

  Tags.of(app).add('Environment', config.envName);
  Tags.of(app).add('ManagedBy', 'cdk');

  Aspects.of(app).add(new PasswordLoginGuard(), { priority: AspectPriority.READONLY });
  Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
  return app;
}
