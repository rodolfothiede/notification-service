import { TransactionCanceledException } from '@aws-sdk/client-dynamodb'
import {
  type DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb'
import type { CreateResult, NotificationRepository } from '../application/ports'
import type { Notification } from '../domain/notification'

/**
 * Single-table layout, keyed by `pk`:
 * - `notification#<id>`: the notification itself
 * - `idempotency#<key>`: points to the notification created with that key
 *
 * Both items expire through DynamoDB TTL (`expiresAt`, epoch seconds), so the
 * table only keeps recent history and idempotency keys can be reused later.
 */
export class DynamoNotificationRepository implements NotificationRepository {
  constructor(
    private readonly client: DynamoDBDocumentClient,
    private readonly tableName: string,
    private readonly retentionDays = 30,
  ) {}

  private static notificationKey = (id: string) => ({ pk: `notification#${id}` })
  private static idempotencyKey = (key: string) => ({ pk: `idempotency#${key}` })

  private expiresAt(from: string): number {
    return Math.floor(new Date(from).getTime() / 1000) + this.retentionDays * 24 * 60 * 60
  }

  async create(notification: Notification): Promise<CreateResult> {
    const item = {
      ...DynamoNotificationRepository.notificationKey(notification.id),
      ...notification,
      expiresAt: this.expiresAt(notification.createdAt),
    }

    if (!notification.idempotencyKey) {
      await this.client.send(
        new PutCommand({ TableName: this.tableName, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }),
      )
      return { notification, created: true }
    }

    try {
      // Both writes succeed together or not at all, so a key never points to a missing notification
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...DynamoNotificationRepository.idempotencyKey(notification.idempotencyKey),
                  notificationId: notification.id,
                  expiresAt: item.expiresAt,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            { Put: { TableName: this.tableName, Item: item, ConditionExpression: 'attribute_not_exists(pk)' } },
          ],
        }),
      )
      return { notification, created: true }
    } catch (error) {
      const keyTaken =
        error instanceof TransactionCanceledException &&
        error.CancellationReasons?.[0]?.Code === 'ConditionalCheckFailed'
      if (!keyTaken) throw error

      const existing = await this.findByIdempotencyKey(notification.idempotencyKey)
      if (!existing) {
        throw new Error(`Idempotency key ${notification.idempotencyKey} points to a missing notification`, {
          cause: error,
        })
      }
      return { notification: existing, created: false }
    }
  }

  async findById(id: string): Promise<Notification | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: DynamoNotificationRepository.notificationKey(id),
        ConsistentRead: true,
      }),
    )
    if (!Item) return undefined
    const { pk: _pk, expiresAt: _expiresAt, ...notification } = Item
    return notification as Notification
  }

  private async findByIdempotencyKey(key: string): Promise<Notification | undefined> {
    const { Item } = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: DynamoNotificationRepository.idempotencyKey(key),
        ConsistentRead: true,
      }),
    )
    return Item ? this.findById(Item.notificationId as string) : undefined
  }

  async markSent(id: string, at: Date): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: DynamoNotificationRepository.notificationKey(id),
        UpdateExpression: 'SET #status = :sent, updatedAt = :at, attempts = attempts + :one REMOVE lastError',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: { ':sent': 'sent', ':at': at.toISOString(), ':one': 1 },
      }),
    )
  }

  async recordFailure(id: string, error: string, final: boolean, at: Date): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: DynamoNotificationRepository.notificationKey(id),
        UpdateExpression: `SET lastError = :error, updatedAt = :at, attempts = attempts + :one${final ? ', #status = :failed' : ''}`,
        ConditionExpression: 'attribute_exists(pk)',
        ...(final ? { ExpressionAttributeNames: { '#status': 'status' } } : {}),
        ExpressionAttributeValues: {
          ':error': error.slice(0, 1000),
          ':at': at.toISOString(),
          ':one': 1,
          ...(final ? { ':failed': 'failed' } : {}),
        },
      }),
    )
  }
}
