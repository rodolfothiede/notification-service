import { describe, expect, it } from 'vitest'
import { createNotification } from '../../src/application/create-notification'
import { ValidationError } from '../../src/domain/errors'
import { InMemoryNotificationRepository, RecordingQueue } from '../../src/infrastructure/in-memory'
import { emailInput, fixedClock, sequentialIds, webhookInput } from './helpers'

const setup = () => {
  const repository = new InMemoryNotificationRepository()
  const queue = new RecordingQueue()
  const create = createNotification({ repository, queue, clock: fixedClock(), newId: sequentialIds() })
  return { repository, queue, create }
}

describe('createNotification', () => {
  it('stores the notification as queued and enqueues its id', async () => {
    const { repository, queue, create } = setup()

    const { notification, replayed } = await create(emailInput)

    expect(replayed).toBe(false)
    expect(notification).toMatchObject({ id: 'id-1', status: 'queued', attempts: 0, message: emailInput })
    expect(await repository.findById('id-1')).toEqual(notification)
    expect(queue.enqueued).toEqual(['id-1'])
  })

  it('rejects invalid input with the list of problems', async () => {
    const { queue, create } = setup()

    const error = await create({ channel: 'email', to: 'not-an-email', subject: '', body: 'x' }).catch((e) => e)

    expect(error).toBeInstanceOf(ValidationError)
    expect((error as ValidationError).issues.map((issue) => issue.path)).toEqual(['to', 'subject'])
    expect(queue.enqueued).toEqual([])
  })

  it('rejects unknown channels', async () => {
    const { create } = setup()
    await expect(create({ channel: 'pigeon' })).rejects.toBeInstanceOf(ValidationError)
  })

  it('rejects webhooks to private addresses', async () => {
    const { create } = setup()
    await expect(create({ ...webhookInput, url: 'https://169.254.169.254/latest/meta-data' })).rejects.toThrow(
      'Invalid notification',
    )
  })

  it('returns the original notification when the idempotency key is reused', async () => {
    const { repository, queue, create } = setup()

    const first = await create(emailInput, 'order-42-shipped')
    await repository.markSent(first.notification.id, new Date())
    const second = await create(emailInput, 'order-42-shipped')

    expect(second.replayed).toBe(true)
    expect(second.notification.id).toBe(first.notification.id)
    expect(second.notification.status).toBe('sent')
    // Already sent, so it is not queued again
    expect(queue.enqueued).toEqual(['id-1'])
  })

  it('enqueues again a replayed notification that is still queued', async () => {
    const { queue, create } = setup()

    await create(emailInput, 'order-42-shipped')
    await create(emailInput, 'order-42-shipped')

    expect(queue.enqueued).toEqual(['id-1', 'id-1'])
  })

  it('rejects malformed idempotency keys', async () => {
    const { create } = setup()
    await expect(create(emailInput, 'bad key!')).rejects.toThrow('Invalid Idempotency-Key header')
  })
})
