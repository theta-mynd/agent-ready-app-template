import { Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import { HostedZone } from 'aws-cdk-lib/aws-route53';
import type { Construct } from 'constructs';
import { cognitoCustomDomainName, type LightEnvConfig } from './config.ts';
import { WebAcl } from './constructs/web-acl.ts';

export interface LightEdgeStackProps extends StackProps {
  readonly config: LightEnvConfig;
}

/**
 * us-east-1 edge resources required by CloudFront and Cognito custom domains:
 * - CloudFront-scoped AWS WAFv2 Web ACL (when `wafMode !== 'none'`).
 * - ACM TLS certificates for `<domainName>` and `auth.<domainName>` (when `domain` is configured).
 */
export class LightEdgeStack extends Stack {
  readonly webAclArn?: string;
  readonly certificate?: ICertificate;
  readonly authCertificate?: ICertificate;

  constructor(scope: Construct, id: string, props: LightEdgeStackProps) {
    super(scope, id, props);
    const { config } = props;

    if (config.wafMode !== 'none') {
      this.webAclArn = new WebAcl(this, 'Waf', {
        prefix: config.prefix,
        scope: 'CLOUDFRONT',
        wafMode: config.wafMode,
        rateLimitPer5Min: config.waf.rateLimitPer5Min,
        maxBodyBytes: config.waf.maxBodyBytes,
        allowedCountries: config.waf.allowedCountries,
        logRetention: config.logRetention,
        removalPolicy: config.removalPolicy,
      }).webAcl.attrArn;
    }

    if (config.domain) {
      const zone = HostedZone.fromHostedZoneAttributes(this, 'Zone', {
        hostedZoneId: config.domain.hostedZoneId,
        zoneName: config.domain.zoneName,
      });

      this.certificate = new Certificate(this, 'ViewerCertificate', {
        domainName: config.domain.domainName,
        validation: CertificateValidation.fromDns(zone),
      });

      // Keep the Cognito custom domain certificate separate from the viewer certificate so updating one does not replace the other.
      this.authCertificate = new Certificate(this, 'AuthCertificate', {
        domainName: cognitoCustomDomainName(config.domain),
        validation: CertificateValidation.fromDns(zone),
      });
    }
  }
}
