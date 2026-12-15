export type Channel = 'email' | 'webhook'

export type NotificationStatus = 'queued' | 'sent' | 'failed'

export interface EmailMessage {
  channel: 'email'
  to: string
  subject: string
  body: string
}

export interface WebhookMessage {
  channel: 'webhook'
  url: string
  payload: Record<string, unknown>
}

export type Message = EmailMessage | WebhookMessage

export interface Notification {
  id: string
  message: Message
  status: NotificationStatus
  /** Delivery attempts made so far, successful or not */
  attempts: number
  createdAt: string
  updatedAt: string
  /** Last delivery error, kept for troubleshooting */
  lastError?: string
  /** Key sent by the client to make retries of the same request safe */
  idempotencyKey?: string
}

export const newNotification = (
  id: string,
  message: Message,
  now: Date,
  idempotencyKey?: string,
): Notification => ({
  id,
  message,
  status: 'queued',
  attempts: 0,
  createdAt: now.toISOString(),
  updatedAt: now.toISOString(),
  ...(idempotencyKey ? { idempotencyKey } : {}),
})
