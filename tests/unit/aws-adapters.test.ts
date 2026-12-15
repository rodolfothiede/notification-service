import { DynamoDBClient, TransactionCanceledException } from '@aws-sdk/client-dynamodb'
import { SendEmailCommand, SESv2Client } from '@aws-sdk/client-sesv2'
import { DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it } from 'vitest'
import { PermanentDeliveryError, TransientDeliveryError } from '../../src/domain/errors'
import { newNotification } from '../../src/domain/notification'
import { DynamoNotificationRepository } from '../../src/infrastructure/dynamodb-notification-repository'
import { SesEmailSender } from '../../src/infrastructure/ses-email-sender'
import { emailInput } from './helpers'

describe('DynamoNotificationRepository', () => {
  const dynamo = mockClient(DynamoDBDocumentClient)
  const repository = new DynamoNotificationRepository(DynamoDBDocumentClient.from(new DynamoDBClient({})), 'table', 30)
  const notification = newNotification('n-1', emailInput, new Date('2026-01-15T12:00:00Z'), 'key-12345')

  beforeEach(() => dynamo.reset())

  it('writes the idempotency key and the notification in one transaction', async () => {
    dynamo.on(TransactWriteCommand).resolves({})

    await expect(repository.create(notification)).resolves.toEqual({ notification, created: true })

    const items = dynamo.commandCalls(TransactWriteCommand)[0]!.args[0].input.TransactItems!
    expect(items.map((item) => item.Put!.Item!.pk)).toEqual(['idempotency#key-12345', 'notification#n-1'])
    // Expires 30 days after creation
    expect(items[1]!.Put!.Item!.expiresAt).toBe(1768478400 + 30 * 86400)
  })

  it('returns the existing notification when the key was already used', async () => {
    dynamo.on(TransactWriteCommand).rejects(
      new TransactionCanceledException({
        message: 'Transaction cancelled',
        $metadata: {},
        CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }],
      }),
    )
    dynamo
      .on(GetCommand, { Key: { pk: 'idempotency#key-12345' } })
      .resolves({ Item: { pk: 'idempotency#key-12345', notificationId: 'n-0' } })
    dynamo
      .on(GetCommand, { Key: { pk: 'notification#n-0' } })
      .resolves({ Item: { pk: 'notification#n-0', expiresAt: 1, ...notification, id: 'n-0', status: 'sent' } })

    const result = await repository.create(notification)

    expect(result.created).toBe(false)
    expect(result.notification).toMatchObject({ id: 'n-0', status: 'sent' })
    expect(result.notification).not.toHaveProperty('pk')
  })

  it('marks the notification as failed only on the final attempt', async () => {
    dynamo.on(UpdateCommand).resolves({})

    await repository.recordFailure('n-1', 'timeout', false, new Date())
    await repository.recordFailure('n-1', 'timeout', true, new Date())

    const [retry, final] = dynamo.commandCalls(UpdateCommand).map((call) => call.args[0].input.UpdateExpression)
    expect(retry).not.toContain('#status')
    expect(final).toContain('#status = :failed')
  })
})

describe('SesEmailSender', () => {
  const ses = mockClient(SESv2Client)
  const sender = new SesEmailSender(new SESv2Client({}), 'notifications@example.com')

  beforeEach(() => ses.reset())

  it('sends a plain-text email from the configured address', async () => {
    ses.on(SendEmailCommand).resolves({ MessageId: 'ses-1' })

    await sender.send(emailInput, 'n-1')

    expect(ses.commandCalls(SendEmailCommand)[0]!.args[0].input).toMatchObject({
      FromEmailAddress: 'notifications@example.com',
      Destination: { ToAddresses: ['ana@example.com'] },
    })
  })

  it('classifies SES errors as permanent or transient', async () => {
    const rejected = Object.assign(new Error('Email address is not verified'), { name: 'MessageRejected' })
    ses.on(SendEmailCommand).rejectsOnce(rejected).rejectsOnce(Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' }))

    await expect(sender.send(emailInput, 'n-1')).rejects.toBeInstanceOf(PermanentDeliveryError)
    await expect(sender.send(emailInput, 'n-1')).rejects.toBeInstanceOf(TransientDeliveryError)
  })
})
