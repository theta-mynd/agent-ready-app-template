import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import {
  AllowedMethods,
  CachePolicy,
  Distribution,
  FunctionEventType,
  HttpVersion,
  OriginProtocolPolicy,
  OriginRequestPolicy,
  OriginSslPolicy,
  ResponseHeadersPolicy,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from 'aws-cdk-lib/aws-cloudfront';
import { VpcOrigin } from 'aws-cdk-lib/aws-cloudfront-origins';
import { CfnSecurityGroupIngress, type IVpc, Peer, Port, SecurityGroup, SubnetType } from 'aws-cdk-lib/aws-ec2';
import type { IRepository } from 'aws-cdk-lib/aws-ecr';
import {
  AwsLogDriver,
  type CfnService,
  Cluster,
  ContainerImage,
  ContainerInsights,
  CpuArchitecture,
  Secret as EcsSecret,
  FargateService,
  FargateTaskDefinition,
  OperatingSystemFamily,
} from 'aws-cdk-lib/aws-ecs';
import {
  type ApplicationListener,
  ApplicationLoadBalancer,
  ApplicationProtocol,
  SslPolicy,
} from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import { PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { LogGroup } from 'aws-cdk-lib/aws-logs';
import { CfnSubscription } from 'aws-cdk-lib/aws-pricingplanmanager';
import { AaaaRecord, ARecord, HostedZone, RecordTarget } from 'aws-cdk-lib/aws-route53';
import { CloudFrontTarget, LoadBalancerTarget } from 'aws-cdk-lib/aws-route53-targets';
import { BlockPublicAccess, Bucket, BucketEncryption, ObjectOwnership } from 'aws-cdk-lib/aws-s3';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { NamespaceType } from 'aws-cdk-lib/aws-servicediscovery';
import type { Construct, IConstruct } from 'constructs';
import type { AuthStack } from './auth-stack.ts';
import { cognitoCustomDomainName, type EnvConfig, type ServiceSize } from './config.ts';
import {
  CLIENT_IP_HEADER,
  clientIpFunction,
  VIEWER_HOST_HEADER,
  VIEWER_PROTO_HEADER,
} from './constructs/client-ip-function.ts';
import { cognitoAppClient } from './constructs/cognito-client.ts';
import { cognitoCustomDomain } from './constructs/cognito-domain.ts';
import { type DataStack, DB } from './data-stack.ts';
import { DB_BOOTSTRAP_SCRIPT } from './db-bootstrap-script.ts';
import { acknowledge } from './nag.ts';
import { appAuthStageEnvironment } from './password-login.ts';
// arat:module:cdk-service-imports

export interface ServiceStackProps extends StackProps {
  readonly config: EnvConfig;
  readonly vpc: IVpc;
  readonly data: DataStack;
  readonly auth: AuthStack;
  /** Container image tag (commit SHA) deployed to `app` and `api` ECS services. */
  readonly imageTag: string;
  /** Container image tag (commit SHA) deployed to one-off migration tasks (`db-bootstrap`, `api-migrate`). */
  readonly jobImageTag: string;
  /** CloudFront-scoped WAFv2 Web ACL ARN from `EdgeStack` (`us-east-1`). */
  readonly webAclArn: string;
  /** Optional `us-east-1` ACM certificate for `<domain>` from `EdgeStack`. */
  readonly viewerCertificate?: ICertificate;
  /** Optional `us-east-1` ACM certificate for `auth.<domain>` from `EdgeStack`. */
  readonly authCertificate?: ICertificate;
  // arat:module:cdk-service-props-type
}

/** Container ports aligned with `apps/web/Dockerfile` (`EXPOSE 8080`) and `apps/api/Dockerfile` (`EXPOSE 8080`). */
export const APP_PORT = 8080;
export const API_PORT = 8080;
const DB_PORT = '5432';

/** Path where both `apps/web/Dockerfile` and `apps/api/Dockerfile` pin the AWS RDS global CA bundle. */
export const RDS_ROOT_CERT = '/certs/rds-global-bundle.pem';

/** Internal ALB health-check route implemented by `apps/web/src/routes/api/health/+server.ts`. */
export const APP_HEALTH_PATH = '/api/health';

/** ECS Service Connect DNS name (`http://api:8080`) in `<prefix>.internal`. */
export const API_DNS_NAME = 'api';

interface TaskSpec {
  readonly name: string;
  readonly repository: IRepository;
  readonly imageTag: string;
  readonly size: Pick<ServiceSize, 'cpu' | 'memoryMiB'>;
  readonly entryPoint?: string[];
  readonly command?: string[];
  readonly port?: { readonly name: string; readonly containerPort: number };
  readonly environment: Record<string, string>;
  readonly secrets: Record<string, EcsSecret>;
  readonly readonlyRootFilesystem: boolean;
}

/**
 * Compute & private ingress tier for the AWS Standard multi-service architecture:
 * - CloudFront Distribution + WAFv2 + CloudFront Function (`x-client-ip`, `x-viewer-host`, `x-viewer-proto`)
 *   -> CloudFront VPC Origin -> Internal ALB (`PRIVATE_WITH_EGRESS`, zero Public IP)
 * - ECS Fargate ARM64 Cluster (`ContainerInsights.ENHANCED`, Service Connect `<prefix>.internal`)
 *   - `app` (`apps/web`, SvelteKit adapter-bun, behind Internal ALB `/api/health`)
 *   - `api` (`apps/api`, Rust Connect RPC, NOT attached to ALB, reachable ONLY via Service Connect `http://api:8080` from `app` SG)
 *   - One-off Fargate tasks (`db-bootstrap`, `api-migrate`) with dedicated `JobSecurityGroup`
 * - Cognito App Client + Managed Login v2 branding + optional custom domain `auth.<domain>` (`DependsOn` parent alias)
 */
export class ServiceStack extends Stack {
  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);
    const { config, vpc, data, auth } = props;
    const appSubnets = { subnetType: SubnetType.PRIVATE_WITH_EGRESS };

    const cluster = new Cluster(this, 'Cluster', {
      clusterName: config.prefix,
      vpc,
      containerInsightsV2: ContainerInsights.ENHANCED,
    });
    cluster.addDefaultCloudMapNamespace({
      name: `${config.prefix}.internal`,
      type: NamespaceType.HTTP,
      useForServiceConnect: true,
    });

    const betterAuthSecret = new Secret(this, 'BetterAuthSecret', {
      secretName: `${config.prefix}/better-auth-secret`,
      description: 'Better Auth signing secret (BETTER_AUTH_SECRET)',
      generateSecretString: { excludePunctuation: true, passwordLength: 64 },
      removalPolicy: config.removalPolicy,
    });
    const internalApiJwtSecret = new Secret(this, 'InternalApiJwtSecret', {
      secretName: `${config.prefix}/internal-api-jwt-secret`,
      description: 'Shared HMAC-SHA256 signing secret for x-app-user-token (INTERNAL_API_JWT_SECRET)',
      generateSecretString: { excludePunctuation: true, passwordLength: 64 },
      removalPolicy: config.removalPolicy,
    });
    for (const secret of [betterAuthSecret, internalApiJwtSecret]) {
      acknowledge(secret, {
        id: 'AwsSolutions-SMG4',
        reason: 'Shared application signing secrets are rotated manually with coordinated ECS service rollouts.',
      });
    }

    const dbHost = data.cluster.clusterEndpoint.hostname;
    const secretField = (secret: Secret, field: string) => EcsSecret.fromSecretsManager(secret, field);

    // ---- Edge & Private Ingress: CloudFront -> VPC Origin -> Internal ALB ----
    const albLogBucket = new Bucket(this, 'AccessLogBucket', {
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [{ expiration: Duration.days(90) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(albLogBucket, {
      id: 'AwsSolutions-S1',
      reason: 'Dedicated S3 bucket storing ALB access logs (does not recursively log access to itself).',
    });

    // CloudFront standard access logs require ACL delivery (`BUCKET_OWNER_PREFERRED`).
    const cdnLogBucket = new Bucket(this, 'CdnLogBucket', {
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_PREFERRED,
      lifecycleRules: [{ expiration: Duration.days(90) }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    acknowledge(cdnLogBucket, {
      id: 'AwsSolutions-S1',
      reason: 'Dedicated S3 bucket storing CloudFront access logs (does not recursively log access to itself).',
    });

    const albSecurityGroup = new SecurityGroup(this, 'AlbSecurityGroup', {
      vpc,
      description: 'Internal ALB: ingress exclusively from CloudFront VPC Origin',
      allowAllOutbound: false,
    });
    const alb = new ApplicationLoadBalancer(this, 'Alb', {
      vpc,
      internetFacing: false,
      vpcSubnets: appSubnets,
      securityGroup: albSecurityGroup,
      dropInvalidHeaderFields: true,
    });
    alb.logAccessLogs(albLogBucket, 'alb');

    let listener: ApplicationListener;
    let originDomainName: string | undefined;
    const domain = config.domain;
    const zone = domain
      ? HostedZone.fromHostedZoneAttributes(this, 'Zone', {
          hostedZoneId: domain.hostedZoneId,
          zoneName: domain.zoneName,
        })
      : undefined;

    if (domain && zone) {
      originDomainName = `origin.${domain.name}`;
      const originCertificate = new Certificate(this, 'OriginCertificate', {
        domainName: originDomainName,
        validation: CertificateValidation.fromDns(zone),
      });
      listener = alb.addListener('Https', {
        protocol: ApplicationProtocol.HTTPS,
        certificates: [originCertificate],
        sslPolicy: SslPolicy.TLS13_RES,
        open: false,
      });
      new ARecord(this, 'OriginRecord', {
        zone,
        recordName: originDomainName,
        target: RecordTarget.fromAlias(new LoadBalancerTarget(alb)),
      });
    } else {
      listener = alb.addListener('Http', { protocol: ApplicationProtocol.HTTP, open: false });
    }

    albSecurityGroup.addIngressRule(
      config.cloudFrontOriginSecurityGroupId
        ? Peer.securityGroupId(config.cloudFrontOriginSecurityGroupId)
        : Peer.prefixList(config.cloudFrontOriginPrefixListId),
      Port.tcp(domain ? 443 : 80),
      'From CloudFront VPC Origin',
    );

    const clientIp = clientIpFunction(this);

    const distribution = new Distribution(this, 'Cdn', {
      comment: `${config.prefix} app`,
      defaultBehavior: {
        origin: VpcOrigin.withApplicationLoadBalancer(alb, {
          vpcOriginName: `${config.prefix}-alb`,
          domainName: originDomainName,
          protocolPolicy: domain ? OriginProtocolPolicy.HTTPS_ONLY : OriginProtocolPolicy.HTTP_ONLY,
          originSslProtocols: [OriginSslPolicy.TLS_V1_2],
        }),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        functionAssociations: [{ eventType: FunctionEventType.VIEWER_REQUEST, function: clientIp }],
        responseHeadersPolicy: ResponseHeadersPolicy.SECURITY_HEADERS,
      },
      domainNames: domain ? [domain.name] : undefined,
      certificate: props.viewerCertificate,
      minimumProtocolVersion: domain ? SecurityPolicyProtocol.TLS_V1_2_2021 : undefined,
      httpVersion: HttpVersion.HTTP2_AND_3,
      webAclId: props.webAclArn,
      enableLogging: true,
      logBucket: cdnLogBucket,
      logFilePrefix: 'cloudfront/',
    });
    acknowledge(distribution, {
      id: 'AwsSolutions-CFR1',
      reason: 'Optional geographic restriction is enforced at the edge via WAF AllowedCountriesOnly.',
    });
    if (!domain) {
      acknowledge(distribution, {
        id: 'AwsSolutions-CFR4',
        reason:
          'Domainless dev uses the default *.cloudfront.net certificate; prod requires a custom domain with TLS 1.2+.',
      });
    }

    if (config.flatRatePlan !== 'none') {
      new CfnSubscription(this, 'CloudFrontFlatRatePlan', {
        planFamily: 'CloudFront',
        planTier: config.flatRatePlan.toUpperCase(),
        resourceArns: [distribution.distributionArn, props.webAclArn],
      });
    }

    // ---- Public Origin & Cognito App Client / Custom Domain ----
    let origin: string;
    let cognitoDomain: string;
    let cognitoDomainAlias: IConstruct | undefined;

    if (domain && zone) {
      const aliasRecord = new ARecord(this, 'AliasRecord', {
        zone,
        recordName: domain.name,
        target: RecordTarget.fromAlias(new CloudFrontTarget(distribution)),
      });
      new AaaaRecord(this, 'AliasRecordIpv6', {
        zone,
        recordName: domain.name,
        target: RecordTarget.fromAlias(new CloudFrontTarget(distribution)),
      });
      origin = `https://${domain.name}`;

      if (auth.prefixDomain) {
        throw new Error(
          `${id} received an AuthStack with a prefix domain while config.domain is set; build AuthStack with the same domain`,
        );
      }
      if (!props.authCertificate) {
        throw new Error(`${id} requires authCertificate from EdgeStack when config.domain is set`);
      }

      const customDomain = cognitoCustomDomain(this, {
        userPool: auth.userPool,
        domainName: cognitoCustomDomainName(domain),
        certificate: props.authCertificate,
        zone,
        parentRecord: aliasRecord,
      });
      cognitoDomain = customDomain.domain.domainName;
      cognitoDomainAlias = customDomain.alias;
    } else {
      origin = `https://${distribution.distributionDomainName}`;
      if (!auth.prefixDomain) {
        throw new Error(`${id} requires AuthStack.prefixDomain when config.domain is not set`);
      }
      cognitoDomain = auth.prefixDomain;
    }

    const cognito = cognitoAppClient(this, {
      prefix: config.prefix,
      userPool: auth.userPool,
      cognitoDomain,
      origin,
      removalPolicy: config.removalPolicy,
    });

    // arat:module:cdk-service-constructs

    // ---- ECS Fargate ARM64 Task Definitions ----
    const createTaskDefinition = (spec: TaskSpec) => {
      const td = new FargateTaskDefinition(this, `${pascal(spec.name)}TaskDef`, {
        family: `${config.prefix}-${spec.name}`,
        cpu: spec.size.cpu,
        memoryLimitMiB: spec.size.memoryMiB,
        runtimePlatform: {
          cpuArchitecture: CpuArchitecture.ARM64,
          operatingSystemFamily: OperatingSystemFamily.LINUX,
        },
      });
      td.addContainer(spec.name, {
        containerName: spec.name,
        image: ContainerImage.fromEcrRepository(spec.repository, spec.imageTag),
        entryPoint: spec.entryPoint,
        command: spec.command,
        portMappings: spec.port ? [{ name: spec.port.name, containerPort: spec.port.containerPort }] : [],
        environment: spec.environment,
        secrets: spec.secrets,
        readonlyRootFilesystem: spec.readonlyRootFilesystem,
        logging: new AwsLogDriver({
          streamPrefix: spec.name,
          logGroup: new LogGroup(this, `${pascal(spec.name)}LogGroup`, {
            logGroupName: `/ecs/${config.prefix}/${spec.name}`,
            retention: config.logRetention,
            removalPolicy: config.removalPolicy,
          }),
        }),
      });
      acknowledge(td, {
        id: 'AwsSolutions-ECS2',
        reason: 'Container environment variables carry non-secret configuration only; all credentials use ECS secrets.',
      });
      acknowledge(td, {
        id: 'AwsSolutions-IAM5[Resource::*]',
        reason:
          'ECS task execution role requires ecr:GetAuthorizationToken, which does not support resource-level ARN scoping.',
      });
      return td;
    };

    // Internal Rust Connect RPC API (`apps/api/Dockerfile`: distroless, listens on PORT=8080, connects via sqlx DATABASE_URL).
    // Container-level healthCheck is omitted because the distroless image intentionally excludes curl/shell.
    const apiTask = createTaskDefinition({
      name: 'api',
      repository: data.apiRepository,
      imageTag: props.imageTag,
      size: config.api,
      port: { name: 'api', containerPort: API_PORT },
      environment: {
        PORT: String(API_PORT),
        RUST_LOG: 'info',
        AUTO_CREATE_PERSONAL_TENANT: String(config.autoCreatePersonalTenant),
        // arat:module:cdk-api-env
      },
      secrets: {
        DATABASE_URL: secretField(data.appUserSecret, 'url'),
        INTERNAL_API_JWT_SECRET: EcsSecret.fromSecretsManager(internalApiJwtSecret),
      },
      readonlyRootFilesystem: true,
    });
    // arat:module:cdk-api-grants

    // One-off task: idempotent PostgreSQL role/schema bootstrap & Secrets Manager connection URL sync.
    const dbBootstrapTask = createTaskDefinition({
      name: 'db-bootstrap',
      repository: data.appRepository,
      imageTag: props.jobImageTag,
      size: { cpu: 256, memoryMiB: 512 },
      entryPoint: ['bun', '-e'],
      command: [DB_BOOTSTRAP_SCRIPT],
      environment: {
        DB_HOST: dbHost,
        DB_PORT,
        DB_NAME: DB.database,
        DB_MASTER_USER: DB.masterUsername,
        RDS_ROOT_CERT,
        AWS_REGION: this.region,
        MIGRATOR_SECRET_ARN: data.migratorSecret.secretArn,
        APP_USER_SECRET_ARN: data.appUserSecret.secretArn,
      },
      secrets: {
        PGPASSWORD: secretField(data.masterSecret, 'password'),
        MIGRATOR_PASSWORD: secretField(data.migratorSecret, 'password'),
        AUTH_USER_PASSWORD: secretField(data.authUserSecret, 'password'),
        APP_USER_PASSWORD: secretField(data.appUserSecret, 'password'),
      },
      readonlyRootFilesystem: true,
    });
    // Allow db-bootstrap to write the derived `url` JSON key exclusively into migrator and app_user secrets.
    dbBootstrapTask.taskRole.addToPrincipalPolicy(
      new PolicyStatement({
        sid: 'SyncDatabaseConnectionUrls',
        actions: ['secretsmanager:PutSecretValue'],
        resources: [data.migratorSecret.secretArn, data.appUserSecret.secretArn],
      }),
    );

    // One-off task: sqlx migrations (`apps/api` `--migrate-only`) creating `auth.*` and `app.*` + FORCE RLS tables.
    const apiMigrateTask = createTaskDefinition({
      name: 'api-migrate',
      repository: data.apiRepository,
      imageTag: props.jobImageTag,
      size: { cpu: 256, memoryMiB: 512 },
      command: ['--migrate-only'],
      environment: {
        RUST_LOG: 'info',
      },
      secrets: {
        DATABASE_URL: secretField(data.migratorSecret, 'url'),
      },
      readonlyRootFilesystem: true,
    });

    // Public-facing SvelteKit BFF (`apps/web/Dockerfile`: adapter-bun on PORT=8080, readonlyRootFilesystem: true).
    // node-postgres reads AUTH_DATABASE_URL (with sslmode=verify-full&sslrootcert=/certs/rds-global-bundle.pem)
    // and merges PGPASSWORD automatically from ECS Secrets Manager injection.
    const appTask = createTaskDefinition({
      name: 'app',
      repository: data.appRepository,
      imageTag: props.imageTag,
      size: config.app,
      port: { name: 'app', containerPort: APP_PORT },
      environment: {
        ARCHITECTURE_VARIANT: 'standard',
        PUBLIC_APP_URL: origin,
        BETTER_AUTH_URL: origin,
        ORIGIN: origin,
        PORT: String(APP_PORT),
        HOST: '0.0.0.0',
        API_BASE_URL: `http://${API_DNS_NAME}:${API_PORT}`,
        AUTH_DATABASE_URL: `postgres://${DB.authUser}@${dbHost}:${DB_PORT}/${DB.database}?sslmode=verify-full&sslrootcert=${RDS_ROOT_CERT}`,
        PGSSLROOTCERT: RDS_ROOT_CERT,
        ADDRESS_HEADER: CLIENT_IP_HEADER,
        HOST_HEADER: VIEWER_HOST_HEADER,
        PROTOCOL_HEADER: VIEWER_PROTO_HEADER,
        AUTH_ACCESS_MODE: config.authAccessMode,
        ALLOWED_EMAILS: config.allowedEmails,
        ALLOWED_DOMAINS: config.allowedDomains,
        ...appAuthStageEnvironment(config.envName, config.enableE2ePasswordAuth),
        ...cognito.environment,
        // arat:module:cdk-app-env
      },
      secrets: {
        PGPASSWORD: secretField(data.authUserSecret, 'password'),
        BETTER_AUTH_SECRET: EcsSecret.fromSecretsManager(betterAuthSecret),
        INTERNAL_API_JWT_SECRET: EcsSecret.fromSecretsManager(internalApiJwtSecret),
        COGNITO_CLIENT_SECRET: EcsSecret.fromSecretsManager(cognito.clientSecret),
      },
      readonlyRootFilesystem: true,
    });
    // Ensure `auth.<domain>` Route 53 alias exists before rolling out new `app` tasks referencing it.
    if (cognitoDomainAlias) {
      appTask.node.defaultChild?.node.addDependency(cognitoDomainAlias);
    }

    // ---- ECS Fargate Services & Service Connect ----
    const createService = (name: string, task: FargateTaskDefinition, size: ServiceSize, serviceConnect: object) => {
      const svc = new FargateService(this, `${pascal(name)}Service`, {
        serviceName: name,
        cluster,
        taskDefinition: task,
        desiredCount: size.desiredCount,
        minHealthyPercent: 100,
        maxHealthyPercent: 200,
        circuitBreaker: { rollback: true },
        vpcSubnets: appSubnets,
        assignPublicIp: false,
        serviceConnectConfiguration: serviceConnect,
      });
      const scaling = svc.autoScaleTaskCount({ minCapacity: size.desiredCount, maxCapacity: size.maxCount });
      scaling.scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
      return svc;
    };

    const apiService = createService('api', apiTask, config.api, {
      services: [{ portMappingName: 'api', dnsName: API_DNS_NAME, port: API_PORT }],
    });
    const appService = createService('app', appTask, config.app, {});

    // Start Service Connect server (`api`) before client (`app`) without creating an SG reference cycle.
    (appService.node.defaultChild as CfnService).addResourceDependency(apiService.node.defaultChild as CfnService);
    apiService.connections.allowFrom(appService, Port.tcp(API_PORT), 'apps/web (BFF) to apps/api via Service Connect');

    listener.addTargets('App', {
      port: APP_PORT,
      protocol: ApplicationProtocol.HTTP,
      targets: [appService],
      healthCheck: { path: APP_HEALTH_PATH, healthyHttpCodes: '200' },
      deregistrationDelay: Duration.seconds(30),
    });

    // Dedicated Security Group for one-off ECS Fargate tasks (`db-bootstrap`, `api-migrate`).
    const jobSecurityGroup = new SecurityGroup(this, 'JobSecurityGroup', {
      vpc,
      description: 'One-off ECS tasks (db-bootstrap, api-migrate)',
    });

    // Allow Aurora PostgreSQL port 5432 exclusively from `app`, `api`, and `job` Security Groups.
    for (const [key, sg] of [
      ['App', appService.connections.securityGroups[0]],
      ['Api', apiService.connections.securityGroups[0]],
      ['Job', jobSecurityGroup],
    ] as const) {
      new CfnSecurityGroupIngress(this, `DbIngressFrom${key}`, {
        groupId: data.dbSecurityGroup.securityGroupId,
        sourceSecurityGroupId: sg.securityGroupId,
        ipProtocol: 'tcp',
        fromPort: 5432,
        toPort: 5432,
        description: `${key} to Aurora PostgreSQL`,
      });
    }
    // arat:module:cdk-service-connections

    // ---- Outputs consumed by deploy scripts & GitHub Actions ----
    const output = (key: string, value: string) => new CfnOutput(this, key, { value });
    output('Url', origin);
    output('DistributionId', distribution.distributionId);
    output('ServiceImageTag', props.imageTag);
    output('ClusterName', cluster.clusterName);
    output('AppServiceName', appService.serviceName);
    output('ApiServiceName', apiService.serviceName);
    output('DbBootstrapTaskFamily', dbBootstrapTask.family);
    output('ApiMigrateTaskFamily', apiMigrateTask.family);
    output('CognitoClientId', cognito.environment.COGNITO_CLIENT_ID);
    if (domain) {
      output('CognitoDomain', cognitoDomain);
    }
    output('JobSecurityGroupId', jobSecurityGroup.securityGroupId);
    output('JobSubnetIds', vpc.selectSubnets(appSubnets).subnetIds.join(','));
    output('AppRepositoryUri', data.appRepository.repositoryUri);
    output('ApiRepositoryUri', data.apiRepository.repositoryUri);
  }
}

function pascal(name: string): string {
  return name.replace(/(^|-)(\w)/g, (_, __, c: string) => c.toUpperCase());
}
