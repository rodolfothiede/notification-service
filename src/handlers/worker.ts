import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { SESv2Client } from '@aws-sdk/client-sesv2'
import { SSMClient } from '@aws-sdk/client-ssm'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { Logger } from '@aws-lambda-powertools/logger'
import { Metrics, MetricUnit } from '@aws-lambda-powertools/metrics'
import type { Context, SQSBatchResponse, SQSEvent } from 'aws-lambda'
import { deliverNotification } from '../application/deliver-notification'
import { DynamoNotificationRepository } from '../infrastructure/dynamodb-notification-repository'
import { SesEmailSender } from '../infrastructure/ses-email-sender'
import { ssmSecret } from '../infrastructure/ssm-secret'
import { WebhookSender } from '../infrastructure/webhook-sender'
import { numberEnv, requireEnv } from './config'
import { processBatch } from './process-batch'

const logger = new Logger({ serviceName: 'notification-worker' })
const metrics = new Metrics({ namespace: 'NotificationService', serviceName: 'notification-worker' })

const repository = new DynamoNotificationRepository(
  DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }),
  requireEnv('TABLE_NAME'),
  numberEnv('RETENTION_DAYS', 30),
)

const deliver = deliverNotification({
  repository,
  clock: { now: () => new Date() },
  maxAttempts: numberEnv('MAX_ATTEMPTS', 5),
  senders: {
    email: new SesEmailSender(new SESv2Client({}), requireEnv('EMAIL_FROM')),
    webhook: new WebhookSender({
      getSecret: ssmSecret(new SSMClient({}), requireEnv('WEBHOOK_SECRET_PARAMETER')),
      timeoutMs: numberEnv('WEBHOOK_TIMEOUT_MS', 5000),
    }),
  },
})

export const handler = async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> => {
  logger.addContext(context)
  try {
    return await processBatch(event, deliver, {
      onOutcome: (notificationId, outcome) => {
        logger.info('Notification processed', { notificationId, ...outcome })
        if (outcome.result === 'sent') metrics.addMetric('NotificationsSent', MetricUnit.Count, 1)
        if (outcome.result === 'failed') metrics.addMetric('NotificationsFailed', MetricUnit.Count, 1)
      },
      onRetry: (notificationId, error) => {
        logger.warn('Delivery will be retried', { notificationId, error: (error as Error).message })
        metrics.addMetric('DeliveryRetries', MetricUnit.Count, 1)
      },
      onInvalidMessage: (messageId) => logger.error('Discarding malformed queue message', { messageId }),
    })
  } finally {
    metrics.publishStoredMetrics()
  }
}
