import type { ChannelSender, CreateResult, NotificationQueue, NotificationRepository } from '../application/ports'
import type { EmailMessage, Notification } from '../domain/notification'

/** Repository kept in memory: used by the tests and by the local development server */
export class InMemoryNotificationRepository implements NotificationRepository {
  readonly items = new Map<string, Notification>()
  private readonly byIdempotencyKey = new Map<string, string>()

  async create(notification: Notification): Promise<CreateResult> {
    const key = notification.idempotencyKey
    const existingId = key ? this.byIdempotencyKey.get(key) : undefined
    if (existingId) return { notification: structuredClone(this.items.get(existingId)!), created: false }

    if (key) this.byIdempotencyKey.set(key, notification.id)
    this.items.set(notification.id, structuredClone(notification))
    return { notification, created: true }
  }

  async findById(id: string): Promise<Notification | undefined> {
    const item = this.items.get(id)
    return item && structuredClone(item)
  }

  async markSent(id: string, at: Date): Promise<void> {
    const item = this.items.get(id)
    if (!item) return
    item.status = 'sent'
    item.attempts += 1
    item.updatedAt = at.toISOString()
    delete item.lastError
  }

  async recordFailure(id: string, error: string, final: boolean, at: Date): Promise<void> {
    const item = this.items.get(id)
    if (!item) return
    item.attempts += 1
    item.lastError = error
    item.updatedAt = at.toISOString()
    if (final) item.status = 'failed'
  }
}

/** Queue that only records what was enqueued */
export class RecordingQueue implements NotificationQueue {
  readonly enqueued: string[] = []

  async enqueue(notificationId: string): Promise<void> {
    this.enqueued.push(notificationId)
  }
}

/** Prints emails instead of sending them: for local development */
export class ConsoleEmailSender implements ChannelSender<EmailMessage> {
  async send(message: EmailMessage, notificationId: string): Promise<void> {
    console.log(
      [`--- email ${notificationId} ---`, `To: ${message.to}`, `Subject: ${message.subject}`, '', message.body, '---'].join(
        '\n',
      ),
    )
  }
}
