import { describe, expect, it, vi } from 'vitest'
import { deliverNotification } from '../../src/application/deliver-notification'
import { PermanentDeliveryError, TransientDeliveryError } from '../../src/domain/errors'
import { newNotification } from '../../src/domain/notification'
import { InMemoryNotificationRepository } from '../../src/infrastructure/in-memory'
import { emailInput, fixedClock, webhookInput } from './helpers'

const setup = async (send = vi.fn(async () => {})) => {
  const repository = new InMemoryNotificationRepository()
  await repository.create(newNotification('n-1', emailInput, new Date('2026-01-15T11:00:00Z')))
  await repository.create(newNotification('n-2', webhookInput, new Date('2026-01-15T11:00:00Z')))
  const webhook = vi.fn(async () => {})
  const deliver = deliverNotification({
    repository,
    clock: fixedClock(),
    maxAttempts: 3,
    senders: { email: { send }, webhook: { send: webhook } },
  })
  return { repository, deliver, send, webhook }
}

describe('deliverNotification', () => {
  it('sends through the channel of the notification and marks it as sent', async () => {
    const { repository, deliver, send, webhook } = await setup()

    await expect(deliver('n-1', 1)).resolves.toEqual({ result: 'sent' })

    expect(send).toHaveBeenCalledWith(emailInput, 'n-1')
    expect(webhook).not.toHaveBeenCalled()
    expect(await repository.findById('n-1')).toMatchObject({
      status: 'sent',
      attempts: 1,
      updatedAt: '2026-01-15T12:00:00.000Z',
    })
  })

  it('does not send twice when the queue delivers a message again', async () => {
    const { deliver, send } = await setup()

    await deliver('n-1', 1)
    await expect(deliver('n-1', 1)).resolves.toEqual({ result: 'skipped', reason: 'already-sent' })

    expect(send).toHaveBeenCalledTimes(1)
  })

  it('skips notifications that no longer exist', async () => {
    const { deliver } = await setup()
    await expect(deliver('missing', 1)).resolves.toEqual({ result: 'skipped', reason: 'not-found' })
  })

  it('marks permanent failures as failed without retrying', async () => {
    const { repository, deliver } = await setup(
      vi.fn(async () => {
        throw new PermanentDeliveryError('SES MessageRejected: address blacklisted')
      }),
    )

    await expect(deliver('n-1', 1)).resolves.toEqual({
      result: 'failed',
      error: 'SES MessageRejected: address blacklisted',
    })
    expect(await repository.findById('n-1')).toMatchObject({ status: 'failed', attempts: 1 })
  })

  it('records transient failures and rethrows so the queue retries', async () => {
    const { repository, deliver } = await setup(
      vi.fn(async () => {
        throw new TransientDeliveryError('SES Throttling')
      }),
    )

    await expect(deliver('n-1', 1)).rejects.toThrow('SES Throttling')
    expect(await repository.findById('n-1')).toMatchObject({
      status: 'queued',
      attempts: 1,
      lastError: 'SES Throttling',
    })
  })

  it('marks the notification as failed on the last attempt, before the dead-letter queue', async () => {
    const { repository, deliver } = await setup(
      vi.fn(async () => {
        throw new TransientDeliveryError('Webhook answered 503')
      }),
    )

    await expect(deliver('n-1', 3)).rejects.toThrow()
    expect(await repository.findById('n-1')).toMatchObject({ status: 'failed' })
  })
})
