import { Match } from 'aws-cdk-lib/assertions';
import { describe, expect, it } from 'vitest';
import { exampleDomain, type Resource, resources, synth, violations } from './synth.ts';

describe('optional kvs module (DynamoDB table, Gateway VPC endpoint, IAM, and env wiring)', () => {
  it('provisions on-demand table with PITR, TTL, DynamoDB Gateway endpoint, least-privilege IAM, and env vars in dev', () => {
    const { stacks, report } = synth({ env: 'dev' });
    expect(violations(report)).toEqual([]);

    const network = stacks.AgentReadyAppDevNetwork;
    network.hasResourceProperties('AWS::EC2::VPCEndpoint', {
      ServiceName: { 'Fn::Join': ['', ['com.amazonaws.', Match.anyValue(), '.dynamodb']] },
      VpcEndpointType: 'Gateway',
    });
    network.resourcePropertiesCountIs('AWS::EC2::VPCEndpoint', { VpcEndpointType: 'Interface' }, 0);

    const service = stacks.AgentReadyAppDevService;
    const tables = resources(service, 'AWS::DynamoDB::Table').filter(([logicalId]) => logicalId.startsWith('KvsTable'));
    expect(tables).toHaveLength(1);
    const [, table] = tables[0];
    expect(table.DeletionPolicy).toBe('Delete');
    expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
    expect(table.Properties.KeySchema).toEqual([
      { AttributeName: 'pk', KeyType: 'HASH' },
      { AttributeName: 'sk', KeyType: 'RANGE' },
    ]);
    expect(table.Properties.TimeToLiveSpecification).toEqual({
      AttributeName: 'expires_at',
      Enabled: true,
    });
    expect(table.Properties.PointInTimeRecoverySpecification).toEqual({
      PointInTimeRecoveryEnabled: true,
      RecoveryPeriodInDays: 1,
    });
    expect(table.Properties.DeletionProtectionEnabled).toBe(false);

    service.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Sid: 'AccessKvsTable',
            Action: ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:Query'],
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
    expect(apiEnvNames).toContain('KVS_TABLE_NAME');
    expect(apiEnvNames).toContain('KVS_DYNAMODB_REGION');
  });

  it('enables deletion protection, Retain policy, and 14-day PITR in prod', () => {
    const { stacks, report } = synth({ env: 'prod', ...exampleDomain });
    expect(violations(report)).toEqual([]);

    const service = stacks.AgentReadyAppProdService;
    const tables = resources(service, 'AWS::DynamoDB::Table').filter(([logicalId]) => logicalId.startsWith('KvsTable'));
    expect(tables).toHaveLength(1);
    const [, table] = tables[0];
    expect(table.DeletionPolicy).toBe('Retain');
    expect(table.Properties.DeletionProtectionEnabled).toBe(true);
    expect(table.Properties.PointInTimeRecoverySpecification).toEqual({
      PointInTimeRecoveryEnabled: true,
      RecoveryPeriodInDays: 14,
    });
  });
});
