import { Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import type { Construct } from 'constructs';
import { cognitoCustomDomainName, type EnvConfig } from './config.ts';
import { WebAcl } from './constructs/web-acl.ts';

export interface EdgeStackProps extends StackProps {
  readonly config: EnvConfig;
}

/**
 * Global edge security stack deployed in `us-east-1` (required by CloudFront and Cognito custom domains):
 * - CloudFront-scoped AWS WAFv2 Web ACL with managed rules, rate limit, and header redaction
 * - Separate ACM certificates for `<domain>` (viewer) and `auth.<domain>` (Cognito Managed Login) when `domain` is set
 *
 * Cross-region outputs are consumed by `ServiceStack` via CDK weak cross-stack references (`Fn::GetStackOutput`),
 * avoiding custom-resource Lambdas.
 */
export class EdgeStack extends Stack {
  readonly webAclArn: string;
  readonly certificate?: ICertificate;
  readonly authCertificate?: ICertificate;

  constructor(scope: Construct, id: string, props: EdgeStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.webAclArn = new WebAcl(this, 'Waf', {
      prefix: config.prefix,
      scope: 'CLOUDFRONT',
      rateLimitPer5Min: config.waf.rateLimitPer5Min,
      maxBodyBytes: config.waf.maxBodyBytes,
      allowedCountries: config.waf.allowedCountries,
      logRetention: config.logRetention,
      removalPolicy: config.removalPolicy,
    }).webAcl.attrArn;

    if (config.domain) {
      const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', {
        hostedZoneId: config.domain.hostedZoneId,
        zoneName: config.domain.zoneName,
      });
      this.certificate = new Certificate(this, 'ViewerCertificate', {
        domainName: config.domain.name,
        validation: CertificateValidation.fromDns(zone),
      });
      this.authCertificate = new Certificate(this, 'AuthCertificate', {
        domainName: cognitoCustomDomainName(config.domain),
        validation: CertificateValidation.fromDns(zone),
      });
    }
  }
}
