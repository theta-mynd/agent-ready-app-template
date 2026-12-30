import { Stack, type StackProps } from 'aws-cdk-lib';
import {
  FlowLogDestination,
  FlowLogTrafficType,
  GatewayVpcEndpointAwsService,
  IpAddresses,
  SubnetType,
  Vpc,
} from 'aws-cdk-lib/aws-ec2';
import { LogGroup } from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import type { EnvConfig } from './config.ts';

export interface NetworkStackProps extends StackProps {
  readonly config: EnvConfig;
}

/**
 * 3-tier VPC across two AZs:
 * - `public` (`PUBLIC`, `/24`): NAT Gateway(s) and IGW only (zero public ingress resources).
 * - `app` (`PRIVATE_WITH_EGRESS`, `/22`): Internal ALB and ECS Fargate tasks (`apps/web`, `apps/api`, one-off jobs).
 * - `db` (`PRIVATE_ISOLATED`, `/24`): Aurora PostgreSQL 18 Serverless v2 (no outbound internet route).
 *
 * Includes a free S3 Gateway Endpoint so ECR image layer pulls bypass NAT Gateway data-processing charges,
 * and CloudWatch VPC Flow Logs (`AwsSolutions-VPC7`).
 */
export class NetworkStack extends Stack {
  readonly vpc: Vpc;

  constructor(scope: Construct, id: string, props: NetworkStackProps) {
    super(scope, id, props);
    const { config } = props;

    this.vpc = new Vpc(this, 'Vpc', {
      vpcName: `${config.prefix}-vpc`,
      ipAddresses: IpAddresses.cidr(config.vpcCidr),
      availabilityZones: config.availabilityZones,
      natGateways: config.natGateways,
      subnetConfiguration: [
        { name: 'public', subnetType: SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'app', subnetType: SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: 'db', subnetType: SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
      gatewayEndpoints: {
        S3: {
          service: GatewayVpcEndpointAwsService.S3,
          subnets: [{ subnetType: SubnetType.PRIVATE_WITH_EGRESS }],
        },
        // arat:module:cdk-vpc-gateway-endpoints
      },
    });

    this.vpc.addFlowLog('FlowLog', {
      destination: FlowLogDestination.toCloudWatchLogs(
        new LogGroup(this, 'FlowLogGroup', {
          logGroupName: `/vpc/${config.prefix}/flow-log`,
          retention: config.logRetention,
          removalPolicy: config.removalPolicy,
        }),
      ),
      trafficType: FlowLogTrafficType.ALL,
    });
  }
}
