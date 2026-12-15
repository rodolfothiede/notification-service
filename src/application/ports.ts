import type { Channel, Message, Notification } from '../domain/notification'

export interface CreateResult {
  notification: Notification
  /** False when the idempotency key was already used: the stored notification is returned */
  created: boolean
}

export interface NotificationRepository {
  /**
   * Stores a new notification. When it carries an idempotency key that was
   * already used, nothing is written and the original notification is returned.
   */
  create(notification: Notification): Promise<CreateResult>
  findById(id: string): Promise<Notification | undefined>
  markSent(id: string, at: Date): Promise<void>
  /** Records a failed attempt; `final` marks the notification as failed for good */
  recordFailure(id: string, error: string, final: boolean, at: Date): Promise<void>
}

export interface NotificationQueue {
  /** Only the id travels through the queue: the repository is the source of truth */
  enqueue(notificationId: string): Promise<void>
}

export interface ChannelSender<M extends Message = Message> {
  send(message: M, notificationId: string): Promise<void>
}

export type Senders = {
  [C in Channel]: ChannelSender<Extract<Message, { channel: C }>>
}

export interface Clock {
  now(): Date
}

export type IdGenerator = () => string
