import { RemovalPolicy } from 'aws-cdk-lib';
import { RetentionDays } from 'aws-cdk-lib/aws-logs';
import { DEFAULT_WAF_MAX_BODY_BYTES, MAX_WAF_CLOUDFRONT_BODY_BYTES } from './constructs/web-acl.ts';

/** CloudFront WAF and pricing plan mode for the AWS Light edge tier. */
export type WafMode = 'none' | 'flat-rate-free' | 'pay-as-you-go';

export const WAF_MODES: readonly WafMode[] = ['none', 'flat-rate-free', 'pay-as-you-go'] as const;

export type EnvName = 'dev' | 'prod';

export type AuthAccessMode = 'allowlist' | 'open';

export interface DomainConfig {
  /** Custom application hostname, e.g. `app.example.com`. */
  readonly domainName: string;
  /** Pre-existing Route 53 public hosted zone ID. */
  readonly hostedZoneId: string;
  /** Root zone name matching `hostedZoneId`, e.g. `example.com`. */
  readonly zoneName: string;
}

export interface LightEnvConfig {
  readonly envName: EnvName;
  /** Lowercase resource prefix (DSQL, S3, Cognito, IAM, SSM, Secrets Manager). */
  readonly prefix: string;
  /** PascalCase CloudFormation stack name prefix. */
  readonly stackPrefix: string;
  readonly region: string;
  readonly wafMode: WafMode;
  readonly waf: {
    /** Rate limit per IP address over a 5-minute window. */
    readonly rateLimitPer5Min: number;
    /**
     * Request body size limit in bytes enforced by `MaxRequestBodySize` (1..65,536).
     * Defaults to 16,384 (16 KB, CloudFront WAF's free inspection ceiling) when `wafMode` is
     * `pay-as-you-go`, and to `undefined` (`none`) when `wafMode` is `flat-rate-free` (which has
     * no managed body-inspecting rules; opt in up to 16,384 bytes via `waf.maxBodyBytes` or
     * `-c wafMaxBodyBytes`). Leaving this undefined keeps those defaults: to disable WAF body-size
     * blocking on `pay-as-you-go` and rely on the web server's own limit (`BODY_SIZE_LIMIT`), set
     * the `wafMaxBodyBytes` context value to `none` (`-c` flag or `context` in `cdk.json`).
     */
    readonly maxBodyBytes?: number;
    /** Optional ISO 3166-1 alpha-2 country allowlist for WAF geo-match rule. */
    readonly allowedCountries?: string[];
  };
  /** Optional custom domain; omits Route 53 aliases and ACM certs when unset. */
  readonly domain?: DomainConfig;
  /** Default auth access control mode passed to apps/web (`allowlist` | `open`). */
  readonly authAccessMode: AuthAccessMode;
  /** When true, provisions a Secrets Manager container for Google OAuth credentials. */
  readonly enableGoogleOAuth: boolean;
  /** Enables E2E email/password login in dev only; strictly forbidden in prod. */
  readonly enableE2ePasswordAuth: boolean;
  /** Monthly AWS Budget threshold in USD (alerts at 50%, 80%, 100%). */
  readonly budgetAmountUsd: number;
  /** Optional email address subscribed to AWS Budgets alerts in addition to SNS. */
  readonly budgetAlertEmail?: string;
  readonly dsql: {
    readonly deletionProtection: boolean;
  };
  readonly web: {
    readonly timeoutSeconds: number;
    readonly maxConcurrencyPerEnvironment: number;
    readonly maxEnvironments: number;
    readonly rateLimit: number;
  };
  readonly github: {
    readonly repository: string;
    readonly repositoryId?: string;
    readonly environment: string;
    readonly oidcHost: string;
  };
  readonly logRetention: RetentionDays;
  readonly removalPolicy: RemovalPolicy;
}

/** Region required by CloudFront for WAFv2 Web ACLs and ACM viewer/Cognito certificates. */
export const EDGE_REGION = 'us-east-1';

/** Subdomain label used for Cognito Managed Login custom domain (`auth.<domainName>`). */
export const COGNITO_CUSTOM_DOMAIN_LABEL = 'auth';

export const cognitoCustomDomainName = (domain: DomainConfig): string =>
  `${COGNITO_CUSTOM_DOMAIN_LABEL}.${domain.domainName}`;

/** Placeholder S3 object key used during offline synth before a bundle zip is uploaded. */
export const UNSET_CODE_KEY = 'unset';

/** S3 key prefix for Lambda Web Function and DB job deployment zips. */
export const CODE_KEY_PREFIX = 'app/';

/** Default GitHub Actions OIDC issuer host for github.com. */
export const GITHUB_OIDC_HOST = 'token.actions.githubusercontent.com';

const OIDC_HOST_PATTERN = /^token\.actions\.(githubusercontent\.com|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.ghe\.com)$/;
const REPOSITORY_ID_PATTERN = /^([\w.-]+)@[1-9]\d*\/([\w.-]+)@[1-9]\d*$/;

/**
 * Placeholder repository name. Replace in `lib/config.ts` or pass `-c githubRepository=<owner/repo>`.
 * GithubOidcStack is intentionally skipped while this placeholder is active.
 */
export const PLACEHOLDER_REPOSITORY = 'example-org/example-repo';

export const isPlaceholderRepository = (repository: string): boolean =>
  repository.toLowerCase() === PLACEHOLDER_REPOSITORY;

export const placeholderRepositoryError = (stackName: string): Error =>
  new Error(
    `${stackName} requires a real githubRepository (currently placeholder '${PLACEHOLDER_REPOSITORY}'). ` +
      'Set github.repository in lib/config.ts or pass -c githubRepository=<owner/repo>.',
  );

/** Environments where ENABLE_E2E_PASSWORD_AUTH may be toggled to true. */
export const E2E_AUTH_ALLOWED_ENVS: readonly EnvName[] = ['dev'];

/** Deterministic Web Function name shared across DataStack bucket policy and WebStack. */
export const webFunctionName = (config: Pick<LightEnvConfig, 'prefix'>): string => `${config.prefix}-app`;

/** Deterministic S3 code bucket name pattern (account + region scoped for global uniqueness). */
export const codeBucketName = (config: Pick<LightEnvConfig, 'prefix'>, account: string, region: string): string =>
  `${config.prefix}-code-${account}-${region}`;

export const lightConfigs: Record<EnvName, LightEnvConfig> = {
  dev: {
    envName: 'dev',
    prefix: 'agent-ready-light-dev',
    stackPrefix: 'AgentReadyLightDev',
    region: 'ap-northeast-1',
    wafMode: 'none',
    waf: { rateLimitPer5Min: 2000 },
    authAccessMode: 'allowlist',
    enableGoogleOAuth: false,
    enableE2ePasswordAuth: false,
    budgetAmountUsd: 10,
    dsql: { deletionProtection: false },
    web: {
      timeoutSeconds: 30,
      maxConcurrencyPerEnvironment: 64,
      maxEnvironments: 2,
      rateLimit: 100,
    },
    github: {
      repository: PLACEHOLDER_REPOSITORY,
      environment: 'dev',
      oidcHost: GITHUB_OIDC_HOST,
    },
    logRetention: RetentionDays.ONE_MONTH,
    removalPolicy: RemovalPolicy.DESTROY,
  },
  prod: {
    envName: 'prod',
    prefix: 'agent-ready-light-prod',
    stackPrefix: 'AgentReadyLightProd',
    region: 'ap-northeast-1',
    wafMode: 'none',
    waf: { rateLimitPer5Min: 2000 },
    authAccessMode: 'allowlist',
    enableGoogleOAuth: false,
    enableE2ePasswordAuth: false,
    budgetAmountUsd: 10,
    dsql: { deletionProtection: true },
    web: {
      timeoutSeconds: 30,
      maxConcurrencyPerEnvironment: 64,
      maxEnvironments: 10,
      rateLimit: 1000,
    },
    github: {
      repository: PLACEHOLDER_REPOSITORY,
      environment: 'prod',
      oidcHost: GITHUB_OIDC_HOST,
    },
    logRetention: RetentionDays.ONE_YEAR,
    removalPolicy: RemovalPolicy.RETAIN,
  },
};

function parseBooleanContext(value: unknown, fallback: boolean, key: string): boolean {
  if (value === undefined || value === '') return fallback;
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  throw new Error(`${key} must be true or false (got ${String(value)})`);
}

function resolveDomain(context: (key: string) => unknown, base?: DomainConfig): DomainConfig | undefined {
  const domainName = (context('domainName') as string | undefined) ?? base?.domainName;
  const hostedZoneId = (context('hostedZoneId') as string | undefined) ?? base?.hostedZoneId;
  const zoneName = (context('zoneName') as string | undefined) ?? base?.zoneName;

  if (domainName === undefined && hostedZoneId === undefined && zoneName === undefined) {
    return undefined;
  }
  if (!domainName || !hostedZoneId || !zoneName) {
    throw new Error('domainName, hostedZoneId, and zoneName must be provided together');
  }
  if (domainName !== zoneName && !domainName.endsWith(`.${zoneName}`)) {
    throw new Error(`domainName ${domainName} must be within zone ${zoneName}`);
  }
  return { domainName, hostedZoneId, zoneName };
}

function resolveAllowedCountries(context: (key: string) => unknown, base?: string[]): string[] | undefined {
  const raw = context('allowedCountries') as string | string[] | undefined;
  if (raw === undefined || raw === '') return base;
  const list = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(',')
        .map((c) => c.trim().toUpperCase())
        .filter(Boolean);
  for (const code of list) {
    if (!/^[A-Z]{2}$/.test(code)) {
      throw new Error(`allowedCountries must contain ISO 3166-1 alpha-2 country codes (got ${code})`);
    }
  }
  return list.length > 0 ? list : undefined;
}

/**
 * Resolves the Light environment configuration from presets and CDK context overrides.
 */
export function resolveConfig(context: (key: string) => unknown): LightEnvConfig {
  const envName = (context('env') ?? 'dev') as string;
  const base = lightConfigs[envName as EnvName];
  if (!base) {
    throw new Error(`context env must be one of ${Object.keys(lightConfigs).join(', ')} (got ${envName})`);
  }

  const wafMode = ((context('wafMode') as string | undefined) ?? base.wafMode) as WafMode;
  if (!WAF_MODES.includes(wafMode)) {
    throw new Error(`wafMode must be one of ${WAF_MODES.join(', ')} (got ${String(wafMode)})`);
  }

  const enableGoogleOAuth = parseBooleanContext(
    context('enableGoogleOAuth'),
    base.enableGoogleOAuth,
    'enableGoogleOAuth',
  );
  const enableE2ePasswordAuth = parseBooleanContext(
    context('enableE2ePasswordAuth'),
    base.enableE2ePasswordAuth,
    'enableE2ePasswordAuth',
  );
  if (enableE2ePasswordAuth && !E2E_AUTH_ALLOWED_ENVS.includes(base.envName)) {
    throw new Error(
      `enableE2ePasswordAuth cannot be enabled in '${base.envName}' (allowed only in: ${E2E_AUTH_ALLOWED_ENVS.join(', ')})`,
    );
  }

  const authAccessMode = ((context('authAccessMode') as string | undefined) ?? base.authAccessMode) as AuthAccessMode;
  if (authAccessMode !== 'allowlist' && authAccessMode !== 'open') {
    throw new Error(`authAccessMode must be 'allowlist' or 'open' (got ${String(authAccessMode)})`);
  }

  const budgetRaw = context('budgetAmountUsd');
  const budgetAmountUsd = budgetRaw === undefined || budgetRaw === '' ? base.budgetAmountUsd : Number(budgetRaw);
  if (!Number.isFinite(budgetAmountUsd) || budgetAmountUsd <= 0) {
    throw new Error(`budgetAmountUsd must be a positive number (got ${String(budgetRaw)})`);
  }

  const budgetAlertEmail = (context('budgetAlertEmail') as string | undefined) || base.budgetAlertEmail;
  if (budgetAlertEmail !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(budgetAlertEmail)) {
    throw new Error(`budgetAlertEmail must be a valid email address (got ${budgetAlertEmail})`);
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

  const domain = resolveDomain(context, base.domain);
  const allowedCountries = resolveAllowedCountries(context, base.waf.allowedCountries);
  const maxBodyBytes = resolveWafMaxBodyBytes(context('wafMaxBodyBytes'), base.waf.maxBodyBytes, wafMode);

  return {
    ...base,
    wafMode,
    waf: { ...base.waf, maxBodyBytes, allowedCountries },
    domain,
    authAccessMode,
    enableGoogleOAuth,
    enableE2ePasswordAuth,
    budgetAmountUsd,
    budgetAlertEmail,
    github: {
      ...base.github,
      repository,
      repositoryId,
      oidcHost,
    },
  };
}

function resolveWafMaxBodyBytes(raw: unknown, fallback: number | undefined, wafMode: WafMode): number | undefined {
  let value: number | undefined;
  if (raw === undefined || raw === '') {
    value = fallback !== undefined ? fallback : wafMode === 'pay-as-you-go' ? DEFAULT_WAF_MAX_BODY_BYTES : undefined;
  } else {
    const normalized = String(raw).trim().toLowerCase();
    if (normalized === 'none' || normalized === '0') {
      return undefined;
    }
    if (!/^\d+$/.test(normalized)) {
      throw new Error(
        `wafMaxBodyBytes must be an integer between 1 and ${MAX_WAF_CLOUDFRONT_BODY_BYTES}, or 'none' (got ${String(raw)})`,
      );
    }
    const parsed = Number(normalized);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_WAF_CLOUDFRONT_BODY_BYTES) {
      throw new Error(
        `wafMaxBodyBytes must be an integer between 1 and ${MAX_WAF_CLOUDFRONT_BODY_BYTES}, or 'none' (got ${String(raw)})`,
      );
    }
    value = parsed;
  }

  if (wafMode === 'flat-rate-free' && value !== undefined && value > DEFAULT_WAF_MAX_BODY_BYTES) {
    throw new Error(
      `wafMaxBodyBytes cannot exceed ${DEFAULT_WAF_MAX_BODY_BYTES} when wafMode is 'flat-rate-free' (got ${value})`,
    );
  }
  return value;
}
