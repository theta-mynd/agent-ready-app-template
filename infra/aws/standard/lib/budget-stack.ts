import { createHash } from 'node:crypto';
import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import type { Construct } from 'constructs';
import type { EnvConfig } from './config.ts';

export interface BudgetStackProps extends StackProps {
  readonly config: EnvConfig;
}

const ALERT_THRESHOLDS_PERCENT = [50, 75, 100] as const;

/**
 * Monthly AWS Budgets guardrail alerting at 50%, 75%, and 100% of `config.budgetAmountUsd`
 * (`$100` dev / `$350` prod) when `budgetNotificationEmail` is configured.
 */
export class BudgetStack extends Stack {
  constructor(scope: Construct, id: string, props: BudgetStackProps) {
    super(scope, id, props);
    const { config } = props;

    const notificationsWithSubscribers = config.budgetNotificationEmail
      ? ALERT_THRESHOLDS_PERCENT.map((threshold) => ({
          notification: {
            notificationType: 'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold,
            thresholdType: 'PERCENTAGE',
          },
          subscribers: [
            {
              subscriptionType: 'EMAIL',
              address: config.budgetNotificationEmail as string,
            },
          ],
        }))
      : undefined;

    // CloudFormation requires replacing AWS::Budgets::Budget when NotificationsWithSubscribers
    // changes, which fails if BudgetName stays fixed. Hashing the resolved notification config
    // changes the name only when notifications change.
    const notificationHash = createHash('sha256')
      .update(
        JSON.stringify({
          thresholds: ALERT_THRESHOLDS_PERCENT,
          email: config.budgetNotificationEmail ?? null,
        }),
      )
      .digest('hex')
      .slice(0, 8);
    const budgetName = `${config.prefix}-monthly-cost-${notificationHash}`;

    const budget = new CfnBudget(this, 'MonthlyCostBudget', {
      budget: {
        budgetName,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: {
          amount: config.budgetAmountUsd,
          unit: 'USD',
        },
      },
      notificationsWithSubscribers,
    });

    new CfnOutput(this, 'BudgetName', { value: budget.ref });
    new CfnOutput(this, 'BudgetAmountUsd', { value: String(config.budgetAmountUsd) });
  }
}
