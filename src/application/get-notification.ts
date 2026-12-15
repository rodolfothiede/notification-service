import type { Notification } from '../domain/notification'
import type { NotificationRepository } from './ports'

/** Public view of a notification: delivery state, without the message content */
export interface NotificationView {
  id: string
  channel: Notification['message']['channel']
  status: Notification['status']
  attempts: number
  createdAt: string
  updatedAt: string
  lastError?: string
}

export const toView = (notification: Notification): NotificationView => ({
  id: notification.id,
  channel: notification.message.channel,
  status: notification.status,
  attempts: notification.attempts,
  createdAt: notification.createdAt,
  updatedAt: notification.updatedAt,
  ...(notification.lastError ? { lastError: notification.lastError } : {}),
})

export const getNotification =
  (deps: { repository: NotificationRepository }) =>
  async (id: string): Promise<NotificationView | undefined> => {
    const notification = await deps.repository.findById(id)
    return notification ? toView(notification) : undefined
  }
