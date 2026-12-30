import { RemovalPolicy } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { DEFAULT_WAF_MAX_BODY_BYTES, MAX_WAF_CLOUDFRONT_BODY_BYTES } from './constructs/web-acl.ts';
import { resolveEnableE2ePasswordAuth } from './password-login.ts';

/** Sizing and scaling parameters for a single ECS Fargate service. */
export interface ServiceSize {
  /** Fargate CPU units (256 = 0.25 vCPU, 512 = 0.5 vCPU). */
  readonly cpu: number;
  readonly memoryMiB: number;
  readonly desiredCount: number;
  readonly maxCount: number;
}

/** Optional custom domain configuration backed by an existing public Route 53 Hosted Zone. */
export interface DomainConfig {
  /** Application hostname (e.g. `app.example.com`). */
  readonly name: string;
  /** Existing Route 53 public hosted zone ID (created outside CDK). */
  readonly hostedZoneId: string;
  /** Hosted zone domain name (e.g. `example.com`). */
  readonly zoneName: string;
}

export type FlatRatePlan = 'none' | 'free' | 'pro';
export type AuthAccessMode = 'allowlist' | 'open';

/** Per-environment configuration (`dev` | `prod`). Customize project values here or via CDK context (`-c`). */
export interface EnvConfig {
  readonly envName: 'dev' | 'prod';
  /** Lowercase resource prefix used in ECR, ECS, Aurora, Secrets Manager, and CloudWatch Log Groups. */
  readonly prefix: string;
  /** PascalCase CloudFormation stack name prefix. */
  readonly stackPrefix: string;
  readonly region: string;
  /** Explicit AZ list so offline synthesis never queries AWS for AZs. */
  readonly availabilityZones: string[];
  readonly vpcCidr: string;
  /** Number of NAT Gateways (`1` in dev for cost control, `2` in prod for 2-AZ HA). */
  readonly natGateways: number;
  readonly aurora: {
    readonly minAcu: number;
    readonly maxAcu: number;
    /** Number of reader instances in addition to the writer (`0` in dev, `1` in prod for Multi-AZ). */
    readonly readers: number;
    readonly deletionProtection: boolean;
    readonly backupRetentionDays: number;
  };
  readonly app: ServiceSize;
  readonly api: ServiceSize;
  /**
   * Custom domain. When set, CloudFront uses `<domain>` with a us-east-1 ACM certificate,
   * CloudFront -> Internal ALB uses HTTPS (`origin.<domain>`), and Cognito Managed Login uses
   * `auth.<domain>`. Required in `prod`.
   */
  readonly domain?: DomainConfig;
  /**
   * Regional CloudFront origin-facing managed prefix list (`com.amazonaws.global.cloudfront.origin-facing`).
   * Used for Internal ALB ingress until `cloudFrontOriginSecurityGroupId` is configured post-first-deploy.
   */
  readonly cloudFrontOriginPrefixListId: string;
  /**
   * Security Group ID (`CloudFront-VPCOrigins-Service-SG`) created by AWS after provisioning the VPC Origin.
   * When set, replaces the managed prefix list on the Internal ALB security group.
   */
  readonly cloudFrontOriginSecurityGroupId?: string;
  readonly waf: {
    /** Per-IP 5-minute request ceiling enforced by the WAF rate-based rule. */
    readonly rateLimitPer5Min: number;
    /**
     * Request body size limit in bytes enforced by `MaxRequestBodySize` (1..65,536).
     * Defaults to 16,384 (16 KB, CloudFront WAF's free inspection ceiling). Leave undefined to
     * disable WAF body-size blocking and enforce a higher limit at the web server.
     * Flat-Rate `free` and `pro` plans cap body inspection at 16 KB, so they reject larger values.
     */
    readonly maxBodyBytes?: number;
    /** Optional ISO 3166-1 alpha-2 country code allowlist. */
    readonly allowedCountries?: string[];
  };
  /**
   * Optional CloudFront Flat-Rate Pricing Plan (`AWS::PricingPlanManager::Subscription`):
   * - `none`: standard pay-as-you-go CloudFront + WAF (default)
   * - `free`: Flat-Rate Free plan (`$0/mo`, up to 3 per account, ineligible during AWS Free Tier)
   * - `pro`: Flat-Rate Pro plan (`$15/mo`; paid plans require out-of-band ApprovePaidSubscription)
   */
  readonly flatRatePlan: FlatRatePlan;
  /**
   * Controls `ENABLE_E2E_PASSWORD_AUTH` on `apps/web`. Defaults to `false` in both `dev` and `prod`.
   * Strictly forbidden (`true` fails synth) in `prod`.
   */
  readonly enableE2ePasswordAuth: boolean;
  /** Better Auth access control mode (`allowlist` default | `open`). */
  readonly authAccessMode: AuthAccessMode;
  readonly allowedEmails: string;
  readonly allowedDomains: string;
  /**
   * Controls `AUTO_CREATE_PERSONAL_TENANT` on `apps/api` (default: `true`).
   * Set `false` for organization-only B2B deployments where tenants are provisioned via `--create-tenant`.
   */
  readonly autoCreatePersonalTenant: boolean;
  /** Monthly AWS Budgets limit in USD (`100` dev / `350` prod). */
  readonly budgetAmountUsd: number;
  /** Optional email address receiving AWS Budgets alerts at 50% / 75% / 100%. */
  readonly budgetNotificationEmail?: string;
  readonly logRetention: RetentionDays;
  readonly removalPolicy: RemovalPolicy;
  readonly github: {
    /** `owner/repo`. When left as PLACEHOLDER_REPOSITORY, GithubOidcStack is omitted from synthesis. */
    readonly repository: string;
    /** Optional immutable repo ID subject format (`OWNER@OWNER-ID/REPO@REPO-ID`). */
    readonly repositoryId?: string;
    /** GitHub Actions Environment name trusted by the OIDC deploy role. */
    readonly environment: string;
    /** OIDC issuer host (`token.actions.githubusercontent.com` or `token.actions.<subdomain>.ghe.com`). */
    readonly oidcHost: string;
  };
  // arat:module:cdk-config-fields
}

/** Subdomain label for Cognito Managed Login custom domains (`auth.<domain>`). */
export const COGNITO_CUSTOM_DOMAIN_LABEL = 'auth';

/** Compute the Cognito Managed Login custom domain (`auth.<domain.name>`). */
export const cognitoCustomDomainName = (domain: DomainConfig): string =>
  `${COGNITO_CUSTOM_DOMAIN_LABEL}.${domain.name}`;

// CloudFront VPC Origins do not support Tokyo AZ ID `apne1-az3`.
// AZ name-to-ID mappings differ per AWS account — verify with `aws ec2 describe-availability-zones`
// before deploying to ensure neither AZ maps to `apne1-az3`.
export const AZS_TOKYO = ['ap-northeast-1a', 'ap-northeast-1c'];

/** AWS-managed `com.amazonaws.global.cloudfront.origin-facing` prefix list ID in `ap-northeast-1`. */
export const CLOUDFRONT_ORIGIN_FACING_TOKYO = 'pl-58a04531';

/** CloudFront Web ACLs and viewer/Cognito ACM certificates must live in `us-east-1`. */
export const EDGE_REGION = 'us-east-1';

export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';
const OIDC_HOST_PATTERN = /^token\.actions\.(githubusercontent\.com|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com)$/;
const REPOSITORY_ID_PATTERN = /^([\w.-]+)@[1-9]\d*\/([\w.-]+)@[1-9]\d*$/;

/** Placeholder repository; GithubOidcStack refuses to synthesize a role trusting this value. */
export const PLACEHOLDER_REPOSITORY = 'example-org/example-repo';

export const isPlaceholderRepository = (repository: string): boolean =>
  repository.toLowerCase() === PLACEHOLDER_REPOSITORY;

export const placeholderRepositoryError = (stackName: string): Error =>
  new Error(
    `${stackName} requires a real githubRepository; it is still the placeholder ${PLACEHOLDER_REPOSITORY} ` +
      '(set github.repository in lib/config.ts or pass -c githubRepository=<owner/repo>).',
  );

export const configs: Record<EnvConfig['envName'], EnvConfig> = {
  dev: {
    envName: 'dev',
    prefix: 'agent-ready-app-dev',
    stackPrefix: 'AgentReadyAppDev',
    region: 'ap-northeast-1',
    availabilityZones: AZS_TOKYO,
    vpcCidr: '10.10.0.0/16',
    natGateways: 1,
    cloudFrontOriginPrefixListId: CLOUDFRONT_ORIGIN_FACING_TOKYO,
    aurora: { minAcu: 0, maxAcu: 2, readers: 0, deletionProtection: false, backupRetentionDays: 1 },
    app: { cpu: 256, memoryMiB: 512, desiredCount: 1, maxCount: 2 },
    api: { cpu: 256, memoryMiB: 512, desiredCount: 1, maxCount: 2 },
    waf: { rateLimitPer5Min: 2000, maxBodyBytes: DEFAULT_WAF_MAX_BODY_BYTES },
    flatRatePlan: 'none',
    enableE2ePasswordAuth: false,
    authAccessMode: 'allowlist',
    allowedEmails: '',
    allowedDomains: '',
    autoCreatePersonalTenant: true,
    budgetAmountUsd: 100,
    logRetention: RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
    github: { repository: PLACEHOLDER_REPOSITORY, environment: 'dev', oidcHost: GITHUB_OIDC_HOST },
    // arat:module:cdk-config-dev
  },
  prod: {
    envName: 'prod',
    prefix: 'agent-ready-app-prod',
    stackPrefix: 'AgentReadyAppProd',
    region: 'ap-northeast-1',
    availabilityZones: AZS_TOKYO,
    vpcCidr: '10.20.0.0/16',
    natGateways: 2,
    cloudFrontOriginPrefixListId: CLOUDFRONT_ORIGIN_FACING_TOKYO,
    aurora: { minAcu: 0.5, maxAcu: 8, readers: 1, deletionProtection: true, backupRetentionDays: 14 },
    app: { cpu: 512, memoryMiB: 1024, desiredCount: 2, maxCount: 6 },
    api: { cpu: 512, memoryMiB: 1024, desiredCount: 2, maxCount: 6 },
    waf: { rateLimitPer5Min: 2000, maxBodyBytes: DEFAULT_WAF_MAX_BODY_BYTES },
    flatRatePlan: 'none',
    enableE2ePasswordAuth: false,
    authAccessMode: 'allowlist',
    allowedEmails: '',
    allowedDomains: '',
    autoCreatePersonalTenant: true,
    budgetAmountUsd: 350,
    logRetention: RetentionDays.ONE_YEAR,
    removalPolicy: RemovalPolicy.RETAIN,
    github: { repository: PLACEHOLDER_REPOSITORY, environment: 'prod', oidcHost: GITHUB_OIDC_HOST },
    // arat:module:cdk-config-prod
  },
};

/**
 * Resolve environment configuration from `configs` and CDK context overrides (`-c`).
 * Enforces production invariants: `prod` requires a custom domain and forbids `enableE2ePasswordAuth=true`.
 */
export function resolveConfig(context: (key: string) => unknown): EnvConfig {
  const envName = (context('env') ?? 'dev') as string;
  const base = configs[envName as EnvConfig['envName']];
  if (!base) {
    throw new Error(`context env must be one of ${Object.keys(configs).join(', ')} (got ${envName})`);
  }

  const repository = (context('githubRepository') as string | undefined) ?? base.github.repository;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) {
    throw new Error(`githubRepository must be owner/repo (got ${repository})`);
  }

  const repositoryId = (context('githubRepositoryId') as string | undefined) ?? base.github.repositoryId;
  if (repositoryId !== undefined) {
    const match = REPOSITORY_ID_PATTERN.exec(repositoryId);
    if (!match) {
      throw new Error(`githubRepositoryId must be OWNER@OWNER-ID/REPO@REPO-ID (got ${repositoryId})`);
    }
    if (`${match[1]}/${match[2]}` !== repository) {
      throw new Error(`githubRepositoryId ${repositoryId} must match githubRepository ${repository}`);
    }
  }

  const oidcHost = (context('githubOidcHost') as string | undefined) ?? base.github.oidcHost;
  if (!OIDC_HOST_PATTERN.test(oidcHost)) {
    throw new Error(
      `githubOidcHost must be ${GITHUB_OIDC_HOST} or token.actions.<SUBDOMAIN>.ghe.com (got ${oidcHost})`,
    );
  }

  const desiredCountRaw = context('desiredCount') as string | number | undefined;
  const desiredCount = desiredCountRaw === undefined ? undefined : Number(desiredCountRaw);
  if (desiredCount !== undefined && !(Number.isInteger(desiredCount) && desiredCount >= 0)) {
    throw new Error(`desiredCount must be a non-negative integer (got ${desiredCountRaw})`);
  }

  const domain = resolveDomain(context, base.domain);
  if (base.envName === 'prod' && !domain) {
    throw new Error(
      'prod requires a custom domain (config.domain or -c domainName=... -c hostedZoneId=... -c zoneName=...) ' +
        'so CloudFront to the Internal ALB is end-to-end HTTPS',
    );
  }

  const cloudFrontOriginSecurityGroupId =
    (context('cloudFrontOriginSecurityGroupId') as string | undefined) || base.cloudFrontOriginSecurityGroupId;
  if (cloudFrontOriginSecurityGroupId !== undefined && !/^sg-[0-9a-f]+$/.test(cloudFrontOriginSecurityGroupId)) {
    throw new Error(
      `cloudFrontOriginSecurityGroupId must be a valid security group ID (got ${cloudFrontOriginSecurityGroupId})`,
    );
  }

  const flatRatePlanRaw = (context('flatRatePlan') as string | undefined) ?? base.flatRatePlan;
  if (flatRatePlanRaw !== 'none' && flatRatePlanRaw !== 'free' && flatRatePlanRaw !== 'pro') {
    throw new Error(`flatRatePlan must be none, free, or pro (got ${flatRatePlanRaw})`);
  }

  const enableE2ePasswordAuth = resolveEnableE2ePasswordAuth(
    base.envName,
    base.enableE2ePasswordAuth,
    context('enableE2ePasswordAuth'),
    'enableE2ePasswordAuth',
  );

  const authAccessModeRaw = (context('authAccessMode') as string | undefined) ?? base.authAccessMode;
  if (authAccessModeRaw !== 'allowlist' && authAccessModeRaw !== 'open') {
    throw new Error(`authAccessMode must be allowlist or open (got ${authAccessModeRaw})`);
  }
  const allowedEmails = (context('allowedEmails') as string | undefined) ?? base.allowedEmails;
  const allowedDomains = (context('allowedDomains') as string | undefined) ?? base.allowedDomains;
  const autoCreatePersonalTenant = resolveBooleanContext(
    context('autoCreatePersonalTenant'),
    base.autoCreatePersonalTenant,
    'autoCreatePersonalTenant',
  );

  const maxBodyBytes = resolveWafMaxBodyBytes(context('wafMaxBodyBytes'), base.waf.maxBodyBytes);
  if (flatRatePlanRaw !== 'none' && maxBodyBytes !== undefined && maxBodyBytes > DEFAULT_WAF_MAX_BODY_BYTES) {
    throw new Error(
      `wafMaxBodyBytes cannot exceed ${DEFAULT_WAF_MAX_BODY_BYTES} when flatRatePlan is '${flatRatePlanRaw}' (got ${maxBodyBytes})`,
    );
  }

  const allowedCountriesRaw = context('allowedCountries') as string | undefined;
  const allowedCountries = allowedCountriesRaw
    ? allowedCountriesRaw
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean)
    : base.waf.allowedCountries;

  const budgetAmountRaw = context('budgetAmountUsd') as string | number | undefined;
  const budgetAmountUsd = budgetAmountRaw === undefined ? base.budgetAmountUsd : Number(budgetAmountRaw);
  if (!Number.isFinite(budgetAmountUsd) || budgetAmountUsd <= 0) {
    throw new Error(`budgetAmountUsd must be a positive number (got ${budgetAmountRaw})`);
  }

  const budgetNotificationEmail =
    (context('budgetNotificationEmail') as string | undefined) || base.budgetNotificationEmail;

  return {
    ...base,
    domain,
    cloudFrontOriginSecurityGroupId,
    waf: { ...base.waf, maxBodyBytes, allowedCountries },
    flatRatePlan: flatRatePlanRaw,
    enableE2ePasswordAuth,
    authAccessMode: authAccessModeRaw,
    allowedEmails,
    allowedDomains,
    autoCreatePersonalTenant,
    budgetAmountUsd,
    budgetNotificationEmail,
    github: { ...base.github, repository, repositoryId, oidcHost },
    app: desiredCount === undefined ? base.app : { ...base.app, desiredCount },
    api: desiredCount === undefined ? base.api : { ...base.api, desiredCount },
    // arat:module:cdk-config-resolve
  };
}

export function resolveDomain(context: (key: string) => unknown, base?: DomainConfig): DomainConfig | undefined {
  const name = (context('domainName') as string | undefined) ?? base?.name;
  const hostedZoneId = (context('hostedZoneId') as string | undefined) ?? base?.hostedZoneId;
  const zoneName = (context('zoneName') as string | undefined) ?? base?.zoneName;
  if (name === undefined && hostedZoneId === undefined && zoneName === undefined) return undefined;
  if (!name || !hostedZoneId || !zoneName) {
    throw new Error('domainName, hostedZoneId, and zoneName must be provided together');
  }
  if (name !== zoneName && !name.endsWith(`.${zoneName}`)) {
    throw new Error(`domainName ${name} must be within hosted zone ${zoneName}`);
  }
  return { name, hostedZoneId, zoneName };
}

function resolveBooleanContext(raw: unknown, fallback: boolean, name: string): boolean {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new Error(`${name} must be true, false, 1, or 0 (got ${String(raw)})`);
}

function resolveWafMaxBodyBytes(raw: unknown, fallback?: number): number | undefined {
  if (raw === undefined || raw === '') return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === 'none' || normalized === '0') return undefined;
  if (!/^\d+$/.test(normalized)) {
    throw new Error(
      `wafMaxBodyBytes must be an integer between 1 and ${MAX_WAF_CLOUDFRONT_BODY_BYTES}, or 'none' (got ${String(raw)})`,
    );
  }
  const value = Number(normalized);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_WAF_CLOUDFRONT_BODY_BYTES) {
    throw new Error(
      `wafMaxBodyBytes must be an integer between 1 and ${MAX_WAF_CLOUDFRONT_BODY_BYTES}, or 'none' (got ${String(raw)})`,
    );
  }
  return value;
}
