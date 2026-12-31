import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { exampleDomain, type Resource, resources, synth, violations } from './synth.ts';

describe('optional cache module (ElastiCache Serverless for Valkey, IAM auth, SG, and env wiring)', () => {
  it('provisions Valkey 9 serverless cache with IAM auth, usage caps, SG 6379-6380, and env vars in dev', () => {
    const { stacks, report } = synth({ env: 'dev' });
    expect(violations(report)).toEqual([]);

    const service = stacks.AgentReadyAppDevService;
    const caches = resources(service, 'AWS::ElastiCache::ServerlessCache');
    expect(caches).toHaveLength(1);
    const [, cache] = caches[0];
    expect(cache.DeletionPolicy).toBe('Delete');
    expect(cache.Properties.Engine).toBe('valkey');
    expect(cache.Properties.MajorEngineVersion).toBe('9');
    expect(cache.Properties.SnapshotRetentionLimit).toBe(0);
    expect(cache.Properties.CacheUsageLimits).toEqual({
      DataStorage: { Maximum: 1, Unit: 'GB' },
      ECPUPerSecond: { Maximum: 1000 },
    });
    expect(cache.Properties.SubnetIds).toHaveLength(2);

    const users = resources(service, 'AWS::ElastiCache::User');
    expect(users).toHaveLength(1);
    const [, user] = users[0];
    expect(user.Properties.Engine).toBe('valkey');
    expect(user.Properties.UserId).toBe(user.Properties.UserName);
    expect(user.Properties.AuthenticationMode).toEqual({ Type: 'iam' });
    expect(user.Properties.AccessString).toBe(
      'on ~* -@all +set +del +@connection +asking +readonly +cluster|slots +cluster|shards +cluster|nodes',
    );

    const groups = resources(service, 'AWS::ElastiCache::UserGroup');
    expect(groups).toHaveLength(1);
    expect(groups[0][1].Properties.Engine).toBe('valkey');
    expect(groups[0][1].Properties.UserIds).toHaveLength(1);

    const cacheIngress = resources(service, 'AWS::EC2::SecurityGroupIngress').filter(([logicalId]) =>
      logicalId.includes('CacheIngressFromApi'),
    );
    expect(cacheIngress).toHaveLength(1);
    expect(cacheIngress[0][1].Properties.IpProtocol).toBe('tcp');
    expect(cacheIngress[0][1].Properties.FromPort).toBe(6379);
    expect(cacheIngress[0][1].Properties.ToPort).toBe(6380);

    service.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'ConnectValkeyCache',
            Action: 'elasticache:Connect',
          }),
        ]),
      },
    });

    const taskDefs: Record<string, Resource['Properties']> = Object.fromEntries(
      resources(service, 'AWS::ECS::TaskDefinition').map(([, r]) => [String(r.Properties.Family), r.Properties]),
    );
    const apiTask = taskDefs['agent-ready-app-dev-api'];
    const apiEnvList = apiTask.ContainerDefinitions[0].Environment as Array<{ Name: string; Value: unknown }>;
    const apiEnv = Object.fromEntries(apiEnvList.map((e) => [e.Name, e.Value]));
    expect(apiEnv).toHaveProperty('CACHE_ENDPOINT');
    expect(apiEnv).toHaveProperty('CACHE_PORT');
    expect(apiEnv).toHaveProperty('CACHE_CLUSTER_NAME');
    expect(apiEnv).toHaveProperty('CACHE_IAM_USER');
    expect(apiEnv).toHaveProperty('CACHE_AWS_REGION');
    expect(apiEnv.CACHE_TLS).toBe('true');
  });

  it('raises caps in prod and still deletes the recomputable cache with the stack', () => {
    const { stacks, report } = synth({ env: 'prod', ...exampleDomain });
    expect(violations(report)).toEqual([]);

    const service = stacks.AgentReadyAppProdService;
    const caches = resources(service, 'AWS::ElastiCache::ServerlessCache');
    expect(caches).toHaveLength(1);
    const [, cache] = caches[0];
    expect(cache.DeletionPolicy).toBe('Delete');
    expect(cache.Properties.CacheUsageLimits).toEqual({
      DataStorage: { Maximum: 5, Unit: 'GB' },
      ECPUPerSecond: { Maximum: 10_000 },
    });
  });
});
