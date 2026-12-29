import type { RemovalPolicy } from 'aws-cdk-lib';
import { LogGroup, type RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnLoggingConfiguration, CfnWebACL } from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';

/** Request headers redacted from WAF sampled requests and CloudWatch Logs. */
export const REDACTED_HEADERS = ['cookie', 'authorization'] as const;

/** Default CloudFront WAF body inspection limit (16 KB, included at no extra cost). */
export const DEFAULT_WAF_MAX_BODY_BYTES = 16_384;

/** Maximum CloudFront WAF body inspection limit (64 KB, via `AssociationConfig` at extra cost). */
export const MAX_WAF_CLOUDFRONT_BODY_BYTES = 65_536;

export interface WebAclProps {
  readonly prefix: string;
  readonly scope: 'CLOUDFRONT' | 'REGIONAL';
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

const managedRule = (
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
 * AWS WAFv2 Web ACL with AWS Managed Rules, per-IP rate limiting, configurable request body size
 * limit, optional geo restriction, and defense-in-depth redaction of `cookie` and `authorization`
 * headers in both sampled requests (`dataProtectionConfig`) and CloudWatch Logs (`redactedFields`).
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
    }

    const rules: Rule[] = [
      managedRule(0, 'AWSManagedRulesAmazonIpReputationList'),
      managedRule(1, 'AWSManagedRulesCommonRuleSet', [
        // Override the managed 8 KB cap to Count; enforce the template's configured limit below.
        { name: 'SizeRestrictions_BODY', actionToUse: { count: {} } },
      ]),
      managedRule(2, 'AWSManagedRulesKnownBadInputsRuleSet'),
      {
        name: 'RateLimitPerIp',
        priority: 10,
        action: { block: {} },
        statement: { rateBasedStatement: { aggregateKeyType: 'IP', limit: props.rateLimitPer5Min } },
        visibilityConfig: visibility('RateLimitPerIp'),
      },
    ];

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
            statement: { geoMatchStatement: { countryCodes: props.allowedCountries } },
          },
        },
        visibilityConfig: visibility('AllowedCountriesOnly'),
      });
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

    // Leave `name` unset so CloudFormation generates a replacement-safe physical name.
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
            field: { fieldType: 'SINGLE_HEADER', fieldKeys: [...REDACTED_HEADERS] },
          },
        ],
      },
    });

    // WAF log groups must begin with `aws-waf-logs-` in the same region as the Web ACL.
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
