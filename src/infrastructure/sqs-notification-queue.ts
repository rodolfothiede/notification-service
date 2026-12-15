import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs'
import type { NotificationQueue } from '../application/ports'

export interface QueueMessage {
  notificationId: string
}

export class SqsNotificationQueue implements NotificationQueue {
  constructor(
    private readonly client: SQSClient,
    private readonly queueUrl: string,
  ) {}

  async enqueue(notificationId: string): Promise<void> {
    const body: QueueMessage = { notificationId }
    await this.client.send(new SendMessageCommand({ QueueUrl: this.queueUrl, MessageBody: JSON.stringify(body) }))
  }
}
