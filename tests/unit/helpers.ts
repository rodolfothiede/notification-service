import type { Message } from '../../src/domain/notification'

export const fixedClock = (iso = '2026-01-15T12:00:00.000Z') => ({ now: () => new Date(iso) })

export const sequentialIds = () => {
  let n = 0
  return () => `id-${++n}`
}

export const emailInput = {
  channel: 'email',
  to: 'ana@example.com',
  subject: 'Your order shipped',
  body: 'It is on its way.',
} as const satisfies Message

export const webhookInput = {
  channel: 'webhook',
  url: 'https://hooks.example.com/orders',
  payload: { orderId: 42 },
} as const satisfies Message
