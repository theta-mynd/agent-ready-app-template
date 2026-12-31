import { AttributeType, BillingMode, Table, TableEncryption } from 'aws-cdk-lib/aws-dynamodb';
import { type IRole, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import type { EnvConfig } from '../config.ts';

export interface KvsTableProps {
  readonly config: EnvConfig;
}

/**
 * On-demand Amazon DynamoDB table for tenant-scoped key-value items (`modules/kvs`).
 *
 * - Partition key: `pk` (`<tenant_id>#<kind>`); sort key: `sk` (tuple-encoded composite key).
 * - On-demand billing (`PAY_PER_REQUEST`): zero fixed cost in Tokyo (`ap-northeast-1`).
 * - AWS-managed encryption at rest, TTL on `expires_at`, point-in-time recovery aligned with
 *   Aurora backup retention (`1..=35` days), and environment-aware deletion protection.
 * - `grantApiAccess` grants only `GetItem`, `PutItem`, `DeleteItem`, and `Query` on this table
 *   (no `Scan`, no wildcards, zero `cdk-nag` suppressions required).
 */
export class KvsTable extends Construct {
  public readonly table: Table;

  constructor(scope: Construct, id: string, props: KvsTableProps) {
    super(scope, id);
    const { config } = props;
    const recoveryPeriodInDays = Math.min(Math.max(config.aurora.backupRetentionDays, 1), 35);

    this.table = new Table(this, 'Table', {
      partitionKey: { name: 'pk', type: AttributeType.STRING },
      sortKey: { name: 'sk', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      encryption: TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
        recoveryPeriodInDays,
      },
      deletionProtection: config.aurora.deletionProtection,
      removalPolicy: config.removalPolicy,
      timeToLiveAttribute: 'expires_at',
    });
  }

  public grantApiAccess(grantee: IRole): void {
    grantee.grantPrincipal.addToPrincipalPolicy(
      new PolicyStatement({
        sid: 'AccessKvsTable',
        actions: ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
        resources: [this.table.tableArn],
      }),
    );
  }
}
