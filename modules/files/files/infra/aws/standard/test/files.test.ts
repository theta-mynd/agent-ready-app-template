import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { exampleDomain, type Resource, resources, synth, violations } from './synth.ts';

describe('optional files module (S3 bucket, CORS, IAM, and env wiring)', () => {
  it('provisions encrypted versioned bucket, CORS, ListBucket + files/* IAM, and env vars in dev', () => {
    const { stacks, report } = synth({ env: 'dev' });
    expect(violations(report)).toEqual([]);

    const service = stacks.AgentReadyAppDevService;
    const filesBuckets = resources(service, 'AWS::S3::Bucket').filter(([logicalId]) =>
      logicalId.startsWith('FilesBucket'),
    );
    expect(filesBuckets).toHaveLength(1);
    const [, bucket] = filesBuckets[0];
    expect(bucket.Properties.VersioningConfiguration).toEqual({ Status: 'Enabled' });
    expect(bucket.Properties.PublicAccessBlockConfiguration).toEqual({
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    });
    expect(bucket.Properties.LifecycleConfiguration.Rules).toEqual([
      {
        Id: 'ExpireNoncurrentVersionsAfterDbBackups',
        Status: 'Enabled',
        NoncurrentVersionExpiration: { NoncurrentDays: 1 },
        ExpiredObjectDeleteMarker: true,
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
      },
    ]);
    expect(bucket.Properties.CorsConfiguration.CorsRules).toEqual([
      {
        AllowedMethods: ['PUT'],
        AllowedOrigins: [expect.anything()],
        AllowedHeaders: ['content-type', 'if-none-match', 'x-amz-checksum-sha256'],
        MaxAge: 3000,
      },
    ]);

    service.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({ Sid: 'ListFilesBucketForNoSuchKey', Action: 's3:ListBucket' }),
          Match.objectLike({
            Sid: 'ManageTenantScopedFiles',
            Action: ['s3:DeleteObject', 's3:GetObject', 's3:PutObject'],
          }),
        ]),
      },
    });

    const taskDefs: Record<string, Resource['Properties']> = Object.fromEntries(
      resources(service, 'AWS::ECS::TaskDefinition').map(([, r]) => [String(r.Properties.Family), r.Properties]),
    );
    const apiEnvNames = taskDefs['agent-ready-app-dev-api'].ContainerDefinitions[0].Environment.map(
      (e: { Name: string }) => e.Name,
    );
    expect(apiEnvNames).toContain('FILES_BUCKET_NAME');
    expect(apiEnvNames).toContain('FILES_S3_REGION');

    const appEnvNames = taskDefs['agent-ready-app-dev-app'].ContainerDefinitions[0].Environment.map(
      (e: { Name: string }) => e.Name,
    );
    expect(appEnvNames).toContain('FILES_BUCKET_ORIGIN');
  });

  it('matches prod noncurrent version retention to Aurora backup retention days (14)', () => {
    const { stacks, report } = synth({ env: 'prod', ...exampleDomain });
    expect(violations(report)).toEqual([]);

    const service = stacks.AgentReadyAppProdService;
    const filesBuckets = resources(service, 'AWS::S3::Bucket').filter(([logicalId]) =>
      logicalId.startsWith('FilesBucket'),
    );
    expect(filesBuckets).toHaveLength(1);
    const [, bucket] = filesBuckets[0];
    expect(bucket.Properties.LifecycleConfiguration.Rules).toEqual([
      {
        Id: 'ExpireNoncurrentVersionsAfterDbBackups',
        Status: 'Enabled',
        NoncurrentVersionExpiration: { NoncurrentDays: 14 },
        ExpiredObjectDeleteMarker: true,
        AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
      },
    ]);
  });
});
