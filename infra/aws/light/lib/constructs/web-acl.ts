import type { RemovalPolicy } from 'aws-cdk-lib';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnLoggingConfiguration, CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';
import type { WafMode } from '../config.ts';

/** CloudFront Flat-Rate Free plan enforces a strict 5-rule ceiling and disallows Rule Groups. */
export const FLAT_RATE_FREE_MAX_RULES = 5;

/** Default CloudFront WAF body inspection limit (16 KB, included at no extra cost). */
export const DEFAULT_WAF_MAX_BODY_BYTES = 16_384;

/** Maximum CloudFront WAF body inspection limit (64 KB, via `AssociationConfig` at extra cost). */
export const MAX_WAF_CLOUDFRONT_BODY_BYTES = 65_536;

/** Headers containing session cookies or bearer tokens redacted from WAF logs and sampled requests. */
export const REDACTED_HEADERS = ['cookie', 'authorization'] as const;

export interface WebAclProps {
  readonly prefix: string;
  readonly scope: 'CLOUDFRONT' | 'REGIONAL';
  readonly wafMode: Exclude<WafMode, 'none'>;
  readonly rateLimitPer5Min: number;
  readonly maxBodyBytes?: number;
  readonly allowedCountries?: string[];
  readonly logRetention: RetentionDays;
  readonly removalPolicy: RemovalPolicy;
}

type Rule = CfnWebACL.RuleProperty;

const visibility = (metricName: string) => ({
  cloudWatchMetricsEnabled: true,
  sampledRequestsEnabled: true,
  metricName,
});

const managedRuleGroup = (
  priority: number,
  name: string,
  ruleActionOverrides?: CfnWebACL.RuleActionOverrideProperty[],
): Rule => ({
  name,
  priority,
  overrideAction: { none: {} },
  statement: {
    managedRuleGroupStatement: {
      vendorName: 'AWS',
      name,
      ...(ruleActionOverrides?.length ? { ruleActionOverrides } : {}),
    },
  },
  visibilityConfig: visibility(name),
});

const resolveSizeInspectionLimit = (maxBodyBytes: number): 'KB_32' | 'KB_48' | 'KB_64' => {
  if (maxBodyBytes <= 32_768) return 'KB_32';
  if (maxBodyBytes <= 49_152) return 'KB_48';
  return 'KB_64';
};

/**
 * CloudFront-scoped AWS WAFv2 Web ACL with dual-layer header redaction (`dataProtectionConfig`
 * for sampled requests/logs and `CfnLoggingConfiguration.redactedFields` for full header omission in logs).
 *
 * - `flat-rate-free`: Respects CloudFront Flat-Rate Free plan limits (max 5 custom rules, no Rule Groups, max 16 KB body inspection).
 * - `pay-as-you-go`: Adds AWS Managed Rule Groups alongside rate limiting, body size limit, and optional geo allowlist.
 */
export class WebAcl extends Construct {
  readonly webAcl: CfnWebACL;

  constructor(scope: Construct, id: string, props: WebAclProps) {
    super(scope, id);

    if (props.maxBodyBytes !== undefined) {
      if (
        !Number.isInteger(props.maxBodyBytes) ||
        props.maxBodyBytes < 1 ||
        props.maxBodyBytes > MAX_WAF_CLOUDFRONT_BODY_BYTES
      ) {
        throw new Error(
          `maxBodyBytes must be an integer between 1 and ${MAX_WAF_CLOUDFRONT_BODY_BYTES} (got ${props.maxBodyBytes})`,
        );
      }
      if (props.wafMode === 'flat-rate-free' && props.maxBodyBytes > DEFAULT_WAF_MAX_BODY_BYTES) {
        throw new Error(
          `CloudFront Flat-Rate Free plan supports body inspection up to ${DEFAULT_WAF_MAX_BODY_BYTES} bytes (got ${props.maxBodyBytes})`,
        );
      }
    }

    const rules: Rule[] = [];

    if (props.wafMode === 'pay-as-you-go') {
      rules.push(
        managedRuleGroup(0, 'AWSManagedRulesAmazonIpReputationList'),
        managedRuleGroup(1, 'AWSManagedRulesCommonRuleSet', [
          // Override the managed 8 KB cap to Count; enforce the template's configured limit below.
          { name: 'SizeRestrictions_BODY', actionToUse: { count: {} } },
        ]),
        managedRuleGroup(2, 'AWSManagedRulesKnownBadInputsRuleSet'),
      );
    }

    rules.push({
      name: 'RateLimitPerIp',
      priority: 10,
      action: { block: {} },
      statement: {
        rateBasedStatement: {
          aggregateKeyType: 'IP',
          limit: props.rateLimitPer5Min,
        },
      },
      visibilityConfig: visibility('RateLimitPerIp'),
    });

    if (props.maxBodyBytes !== undefined) {
      rules.push({
        name: 'MaxRequestBodySize',
        priority: 15,
        action: { block: {} },
        statement: {
          sizeConstraintStatement: {
            fieldToMatch: { body: { oversizeHandling: 'MATCH' } },
            comparisonOperator: 'GT',
            size: props.maxBodyBytes,
            textTransformations: [{ priority: 0, type: 'NONE' }],
          },
        },
        visibilityConfig: visibility('MaxRequestBodySize'),
      });
    }

    if (props.allowedCountries?.length) {
      rules.push({
        name: 'AllowedCountriesOnly',
        priority: 20,
        action: { block: {} },
        statement: {
          notStatement: {
            statement: {
              geoMatchStatement: {
                countryCodes: props.allowedCountries,
              },
            },
          },
        },
        visibilityConfig: visibility('AllowedCountriesOnly'),
      });
    }

    if (props.wafMode === 'flat-rate-free' && rules.length > FLAT_RATE_FREE_MAX_RULES) {
      throw new Error(
        `CloudFront Flat-Rate Free plan allows at most ${FLAT_RATE_FREE_MAX_RULES} WAF rules (got ${rules.length})`,
      );
    }

    const associationConfig =
      props.scope === 'CLOUDFRONT' &&
      props.maxBodyBytes !== undefined &&
      props.maxBodyBytes > DEFAULT_WAF_MAX_BODY_BYTES
        ? {
            requestBody: {
              CLOUDFRONT: {
                defaultSizeInspectionLimit: resolveSizeInspectionLimit(props.maxBodyBytes),
              },
            },
          }
        : undefined;

    this.webAcl = new CfnWebACL(this, 'WebAcl', {
      scope: props.scope,
      defaultAction: { allow: {} },
      rules,
      visibilityConfig: visibility(`${props.prefix}-web-acl`),
      ...(associationConfig ? { associationConfig } : {}),
      dataProtectionConfig: {
        dataProtections: [
          {
            action: 'SUBSTITUTION',
            field: {
              fieldType: 'SINGLE_HEADER',
              fieldKeys: [...REDACTED_HEADERS],
            },
          },
        ],
      },
    });

    // AWS WAF requires CloudWatch log group names to begin with `aws-waf-logs-`.
    const logGroup = new LogGroup(this, 'LogGroup', {
      logGroupName: `aws-waf-logs-${props.prefix}`,
      retention: props.logRetention,
      removalPolicy: props.removalPolicy,
    });

    new CfnLoggingConfiguration(this, 'Logging', {
      resourceArn: this.webAcl.attrArn,
      logDestinationConfigs: [logGroup.logGroupArn],
      redactedFields: REDACTED_HEADERS.map((name) => ({ singleHeader: { Name: name } })),
    });
  }
}
