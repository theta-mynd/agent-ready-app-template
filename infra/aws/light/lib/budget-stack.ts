import { createHash } from 'node:crypto';
import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { PolicyStatement, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Topic } from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import type { LightEnvConfig } from './config.ts';
import { acknowledge } from './nag.ts';

export interface BudgetStackProps extends StackProps {
  readonly config: LightEnvConfig;
}

/** Alert thresholds (% of monthly USD budget) for the AWS Light cost guardrail. */
export const BUDGET_ALERT_THRESHOLDS = [50, 80, 100] as const;

/**
 * AWS Budgets monthly cost guardrail ($10 USD default) firing alerts at 50%, 80%, and 100% actual spend.
 * Routes notifications to a dedicated SNS topic ($0 idle) and optional email subscriber (`budgetAlertEmail`).
 */
export class BudgetStack extends Stack {
  readonly alertTopic: Topic;
  readonly budget: CfnBudget;

  constructor(scope: Construct, id: string, props: BudgetStackProps) {
    super(scope, id, props);
    const { config } = props;

    const topicName = `${config.prefix}-budget-alerts`;
    this.alertTopic = new Topic(this, 'BudgetAlertTopic', {
      topicName,
      displayName: `${config.prefix} AWS Budget Alerts`,
      enforceSSL: true,
    });
    this.alertTopic.addToResourcePolicy(
      new PolicyStatement({
        sid: 'AllowAwsBudgetsPublish',
        principals: [new ServicePrincipal('budgets.amazonaws.com')],
        actions: ['sns:Publish'],
        resources: [this.alertTopic.topicArn],
        conditions: {
          StringEquals: {
            'aws:SourceAccount': this.account,
          },
        },
      }),
    );
    acknowledge(this.alertTopic, {
      id: 'AwsSolutions-SNS2',
      reason:
        'Omits customer-managed KMS key ($1/month) to stay within the <$10/month Light budget; AWS Budgets alerts contain no secrets.',
    });

    const subscribers: CfnBudget.SubscriberProperty[] = [
      {
        subscriptionType: 'SNS',
        address: this.alertTopic.topicArn,
      },
    ];
    if (config.budgetAlertEmail) {
      subscribers.push({
        subscriptionType: 'EMAIL',
        address: config.budgetAlertEmail,
      });
    }

    const notificationsWithSubscribers = BUDGET_ALERT_THRESHOLDS.map((threshold) => ({
      notification: {
        notificationType: 'ACTUAL',
        comparisonOperator: 'GREATER_THAN',
        thresholdType: 'PERCENTAGE',
        threshold,
      },
      subscribers,
    }));

    // CloudFormation requires replacing AWS::Budgets::Budget when NotificationsWithSubscribers
    // changes, which fails if BudgetName stays fixed. Hash the whole property so that any
    // notification change (email, threshold, type, operator) also changes the name. resolve()
    // turns the topic ARN token into a stable Ref, so topicName is added to cover topic renames.
    const notificationHash = createHash('sha256')
      .update(JSON.stringify({ topicName, notifications: this.resolve(notificationsWithSubscribers) }))
      .digest('hex')
      .slice(0, 8);
    const budgetName = `${config.prefix}-monthly-budget-${notificationHash}`;
    this.budget = new CfnBudget(this, 'MonthlyBudget', {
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

    new CfnOutput(this, 'BudgetName', { value: this.budget.ref });
    new CfnOutput(this, 'BudgetAlertTopicArn', { value: this.alertTopic.topicArn });
  }
}
