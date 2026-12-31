import { ArnFormat, RemovalPolicy, Stack } from 'aws-cdk-lib';
import {
  CfnSecurityGroupIngress,
  type ISecurityGroup,
  type IVpc,
  SecurityGroup,
  SubnetType,
} from 'aws-cdk-lib/aws-ec2';
import { CfnServerlessCache, CfnUser, CfnUserGroup } from 'aws-cdk-lib/aws-elasticache';
import { type IRole, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import type { EnvConfig } from '../config.ts';

export interface ValkeyCacheProps {
  readonly config: EnvConfig;
  readonly vpc: IVpc;
}

/**
 * ElastiCache Serverless for Valkey 9 (`modules/cache`).
 *
 * - **Fixed minimum cost:** Serverless for Valkey bills at least 100 MB (~$7/month in Tokyo).
 *   Do not add this module unless measurements show PostgreSQL 18 is too slow for the case.
 * - **Cluster mode + TLS:** Enabled by default on ElastiCache Serverless; major engine version `9`
 *   supports `SET ... IFEQ` for marker-based stale-write protection.
 * - **IAM authentication only:** Creates a single IAM-enabled Valkey user (`userId === userName`)
 *   with least-privilege ACL commands and attaches it to a Valkey user group (no passwordless or
 *   `default` user).
 * - **Usage caps:** Caps `DataStorage` and `ECPUPerSecond` without setting minimums so billing
 *   stays at the 100 MB floor when idle and a bug cannot cause runaway spend.
 * - **Network:** Placed in `PRIVATE_ISOLATED` subnets with ingress restricted to TCP `6379-6380`
 *   from the API ECS service Security Group via `allowFromApi`.
 */
export class ValkeyCache extends Construct {
  public readonly cacheName: string;
  public readonly apiUserId: string;
  public readonly securityGroup: SecurityGroup;
  public readonly serverlessCache: CfnServerlessCache;
  public readonly endpointAddress: string;
  public readonly endpointPort: string;

  constructor(scope: Construct, id: string, props: ValkeyCacheProps) {
    super(scope, id);
    const { config, vpc } = props;
    const isProd = config.envName === 'prod';

    this.cacheName = boundedName(config.prefix, '-cache', 40);
    this.apiUserId = boundedName(config.prefix, '-cache-api', 40);
    const userGroupId = boundedName(config.prefix, '-cache-ug', 40);

    this.securityGroup = new SecurityGroup(this, 'SecurityGroup', {
      vpc,
      description: 'ElastiCache Serverless for Valkey: ingress on ports 6379-6380 from API only',
      allowAllOutbound: false,
    });

    const apiUser = new CfnUser(this, 'ApiUser', {
      engine: 'valkey',
      userId: this.apiUserId,
      // ElastiCache requires UserId and UserName to match for IAM-authenticated users.
      userName: this.apiUserId,
      authenticationMode: { Type: 'iam' },
      accessString:
        'on ~* -@all +set +del +@connection +asking +readonly +cluster|slots +cluster|shards +cluster|nodes',
    });

    const userGroup = new CfnUserGroup(this, 'UserGroup', {
      engine: 'valkey',
      userGroupId,
      userIds: [apiUser.userId],
    });
    userGroup.addResourceDependency(apiUser);

    this.serverlessCache = new CfnServerlessCache(this, 'ServerlessCache', {
      serverlessCacheName: this.cacheName,
      description: `${config.prefix} shared Valkey cache`,
      engine: 'valkey',
      majorEngineVersion: '9',
      subnetIds: vpc.selectSubnets({ subnetType: SubnetType.PRIVATE_ISOLATED }).subnetIds,
      securityGroupIds: [this.securityGroup.securityGroupId],
      userGroupId: userGroup.userGroupId,
      cacheUsageLimits: {
        dataStorage: {
          maximum: isProd ? 5 : 1,
          unit: 'GB',
        },
        ecpuPerSecond: {
          maximum: isProd ? 10_000 : 1_000,
        },
      },
      snapshotRetentionLimit: 0,
    });
    this.serverlessCache.addResourceDependency(userGroup);
    // Recomputable data, so never retained: a leftover cache would keep billing its fixed minimum
    // and keep its Security Group in use, which then cannot be deleted.
    this.serverlessCache.applyRemovalPolicy(RemovalPolicy.DESTROY);

    this.endpointAddress = this.serverlessCache.attrEndpointAddress;
    this.endpointPort = this.serverlessCache.attrEndpointPort;
  }

  public allowFromApi(apiSecurityGroup: ISecurityGroup): void {
    new CfnSecurityGroupIngress(this, 'IngressFromApi', {
      groupId: this.securityGroup.securityGroupId,
      sourceSecurityGroupId: apiSecurityGroup.securityGroupId,
      ipProtocol: 'tcp',
      fromPort: 6379,
      toPort: 6380,
      description: 'API to ElastiCache Serverless for Valkey (TLS)',
    });
  }

  public grantApiAccess(grantee: IRole): void {
    const stack = Stack.of(this);
    const cacheArn = stack.formatArn({
      service: 'elasticache',
      resource: 'serverlesscache',
      resourceName: this.cacheName,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });
    const userArn = stack.formatArn({
      service: 'elasticache',
      resource: 'user',
      resourceName: this.apiUserId,
      arnFormat: ArnFormat.COLON_RESOURCE_NAME,
    });

    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        sid: 'ConnectValkeyCache',
        actions: ['elasticache:Connect'],
        resources: [cacheArn, userArn],
      }),
    );
  }
}

function boundedName(prefix: string, suffix: string, maxLen: number): string {
  const normalized = prefix.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const maxPrefix = maxLen - suffix.length;
  const trimmedPrefix = normalized.slice(0, maxPrefix).replace(/-+$/g, '');
  return `${trimmedPrefix}${suffix}`;
}
