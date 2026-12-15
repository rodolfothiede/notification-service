import { ValidationError } from '../domain/errors'
import { newNotification, type Notification } from '../domain/notification'
import type { WebhookUrlPolicy } from '../domain/webhook-url'
import type { Clock, IdGenerator, NotificationQueue, NotificationRepository } from './ports'
import { createNotificationSchema, idempotencyKeySchema } from './schemas'

export interface CreateNotificationDeps {
  repository: NotificationRepository
  queue: NotificationQueue
  clock: Clock
  newId: IdGenerator
  webhookPolicy?: WebhookUrlPolicy
}

export interface CreateNotificationResult {
  notification: Notification
  /** True when this request repeated an earlier one with the same idempotency key */
  replayed: boolean
}

const toIssues = (error: { issues: { path: PropertyKey[]; message: string }[] }) =>
  error.issues.map((issue) => ({ path: issue.path.map(String).join('.'), message: issue.message }))

/**
 * Accepts a notification and queues it for delivery.
 *
 * Retries are safe: with the same idempotency key the original notification is
 * returned instead of a new one. If that notification is still queued it is
 * enqueued again, which covers a crash between storing it and enqueueing it.
 * The worker skips notifications that were already sent, so a duplicate queue
 * message never causes a duplicate delivery.
 */
export const createNotification =
  (deps: CreateNotificationDeps) =>
  async (body: unknown, idempotencyKey?: string): Promise<CreateNotificationResult> => {
    const parsed = createNotificationSchema(deps.webhookPolicy).safeParse(body)
    if (!parsed.success) throw new ValidationError('Invalid notification', toIssues(parsed.error))

    if (idempotencyKey !== undefined) {
      const key = idempotencyKeySchema.safeParse(idempotencyKey)
      if (!key.success) {
        throw new ValidationError('Invalid Idempotency-Key header', toIssues(key.error).map((issue) => ({ ...issue, path: 'Idempotency-Key' })))
      }
    }

    const candidate = newNotification(deps.newId(), parsed.data, deps.clock.now(), idempotencyKey)
    const { notification, created } = await deps.repository.create(candidate)

    if (notification.status === 'queued') await deps.queue.enqueue(notification.id)

    return { notification, replayed: !created }
  }
