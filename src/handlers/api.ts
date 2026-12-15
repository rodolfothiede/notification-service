import { randomUUID } from 'node:crypto'
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { SQSClient } from '@aws-sdk/client-sqs'
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb'
import { Logger } from '@aws-lambda-powertools/logger'
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from 'aws-lambda'
import { createNotification } from '../application/create-notification'
import { getNotification } from '../application/get-notification'
import { handleRequest } from '../http/routes'
import { DynamoNotificationRepository } from '../infrastructure/dynamodb-notification-repository'
import { SqsNotificationQueue } from '../infrastructure/sqs-notification-queue'
import { numberEnv, requireEnv } from './config'

const logger = new Logger({ serviceName: 'notification-api' })

// Created once per Lambda instance and reused across invocations
const repository = new DynamoNotificationRepository(
  DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }),
  requireEnv('TABLE_NAME'),
  numberEnv('RETENTION_DAYS', 30),
)
const queue = new SqsNotificationQueue(new SQSClient({}), requireEnv('QUEUE_URL'))
const clock = { now: () => new Date() }

const route = handleRequest({
  createNotification: createNotification({ repository, queue, clock, newId: randomUUID }),
  getNotification: getNotification({ repository }),
  onError: (error) => logger.error('Request failed', error as Error),
})

export const handler = async (event: APIGatewayProxyEventV2, context: Context): Promise<APIGatewayProxyResultV2> => {
  logger.addContext(context)
  const body = event.body && event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body

  const response = await route({
    method: event.requestContext.http.method,
    path: event.rawPath,
    headers: Object.fromEntries(Object.entries(event.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])),
    ...(body !== undefined ? { body } : {}),
  })

  logger.info('Request handled', {
    method: event.requestContext.http.method,
    path: event.rawPath,
    statusCode: response.statusCode,
  })
  return response
}
