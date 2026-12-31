import { type CfnElement, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import { type IRole, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { BlockPublicAccess, Bucket, BucketEncryption, HttpMethods, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';
import type { EnvConfig } from '../config.ts';
import { acknowledge } from '../nag.ts';

export interface FilesBucketProps {
  readonly config: EnvConfig;
  /** Exact web application origin permitted to send direct presigned PUT uploads. */
  readonly allowedOrigin: string;
}

/**
 * Private versioned Amazon S3 bucket for direct-to-S3 uploads (`modules/files`).
 *
 * - Dedicated access log bucket (avoids circular CloudFormation dependency with ALB/CloudFront).
 * - Block Public Access, SSE-S3 encryption, TLS-only (`enforceSSL`), BucketOwnerEnforced.
 * - Noncurrent versions are retained at least as long as Aurora PostgreSQL backups so a
 *   restored database still finds its referenced files.
 * - CORS permits `PUT` exclusively from the app origin with `content-type`, `if-none-match`,
 *   and `x-amz-checksum-sha256`.
 * - `grantApiAccess` includes `s3:ListBucket` on the bucket ARN so missing objects return
 *   `NoSuchKey` instead of `AccessDenied`, plus object actions scoped to `files/*`.
 */
export class FilesBucket extends Construct {
  public readonly bucket: Bucket;
  public readonly bucketOrigin: string;

  constructor(scope: Construct, id: string, props: FilesBucketProps) {
    super(scope, id);
    const { config, allowedOrigin } = props;
    const backupDays = Math.max(config.aurora.backupRetentionDays, 1);

    const accessLogsBucket = new Bucket(this, 'AccessLogBucket', {
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: Duration.days(90) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(accessLogsBucket, {
      id: 'AwsSolutions-S1',
      reason: 'Dedicated S3 bucket storing files bucket access logs (does not recursively log access to itself).',
    });

    this.bucket = new Bucket(this, 'Bucket', {
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: true,
      serverAccessLogsBucket: accessLogsBucket,
      serverAccessLogsPrefix: 'files-s3/',
      lifecycleRules: [
        {
          id: 'ExpireNoncurrentVersionsAfterDbBackups',
          noncurrentVersionExpiration: Duration.days(backupDays),
          // Removes the marker of a deleted file once its last version is gone.
          expiredObjectDeleteMarker: true,
          abortIncompleteMultipartUploadAfter: Duration.days(1),
        },
      ],
      cors: [
        {
          allowedMethods: [HttpMethods.PUT],
          allowedOrigins: [allowedOrigin],
          allowedHeaders: ['content-type', 'if-none-match', 'x-amz-checksum-sha256'],
          maxAge: 3000,
        },
      ],
      removalPolicy: config.removalPolicy,
      autoDeleteObjects: false,
    });

    this.bucketOrigin = `https://${this.bucket.bucketRegionalDomainName}`;
  }

  public grantApiAccess(grantee: IRole): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        sid: 'ListFilesBucketForNoSuchKey',
        actions: ['s3:ListBucket'],
        resources: [this.bucket.bucketArn],
      }),
    );
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        sid: 'ManageTenantScopedFiles',
        actions: ['s3:PutObject', 's3:GetObject', 's3:DeleteObject'],
        resources: [`${this.bucket.bucketArn}/files/*`],
      }),
    );
    const bucketLogicalId = Stack.of(this).getLogicalId(this.bucket.node.defaultChild as CfnElement);
    acknowledge(grantee, {
      id: `AwsSolutions-IAM5[Resource::<${bucketLogicalId}.Arn>/files/*]`,
      reason: 'File object keys are dynamically generated under the fixed files/<tenant_id>/<file_id> prefix.',
    });
  }
}
