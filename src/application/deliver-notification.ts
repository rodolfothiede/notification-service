import { PermanentDeliveryError } from '../domain/errors'
import type { Message } from '../domain/notification'
import type { ChannelSender, Clock, NotificationRepository, Senders } from './ports'

export interface DeliverNotificationDeps {
  repository: NotificationRepository
  senders: Senders
  clock: Clock
  /** Same value as the queue's maxReceiveCount: the last attempt before the dead-letter queue */
  maxAttempts: number
}

export type DeliveryOutcome =
  | { result: 'sent' }
  | { result: 'skipped'; reason: 'not-found' | 'already-sent' | 'already-failed' }
  | { result: 'failed'; error: string }

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * Delivers one queued notification.
 *
 * - Sent or already finished: returns normally and the queue message is deleted.
 * - Permanent failure: marked as failed and returns normally, so it is not retried.
 * - Transient failure: the attempt is recorded and the error is rethrown, so the
 *   message becomes visible again and is retried. On the last attempt the
 *   notification is marked as failed before the message moves to the dead-letter queue.
 */
export const deliverNotification =
  (deps: DeliverNotificationDeps) =>
  async (notificationId: string, attempt: number): Promise<DeliveryOutcome> => {
    const notification = await deps.repository.findById(notificationId)
    if (!notification) return { result: 'skipped', reason: 'not-found' }
    if (notification.status === 'sent') return { result: 'skipped', reason: 'already-sent' }
    if (notification.status === 'failed') return { result: 'skipped', reason: 'already-failed' }

    const sender = deps.senders[notification.message.channel] as ChannelSender<Message>
    try {
      await sender.send(notification.message, notification.id)
    } catch (error) {
      const message = errorMessage(error)
      const permanent = error instanceof PermanentDeliveryError
      const final = permanent || attempt >= deps.maxAttempts
      await deps.repository.recordFailure(notification.id, message, final, deps.clock.now())
      if (permanent) return { result: 'failed', error: message }
      throw error
    }

    await deps.repository.markSent(notification.id, deps.clock.now())
    return { result: 'sent' }
  }
