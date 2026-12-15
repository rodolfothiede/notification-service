import { describe, expect, it, vi } from 'vitest'
import { createNotification } from '../../src/application/create-notification'
import { getNotification } from '../../src/application/get-notification'
import { handleRequest, type HttpRequest } from '../../src/http/routes'
import { InMemoryNotificationRepository, RecordingQueue } from '../../src/infrastructure/in-memory'
import { emailInput, fixedClock, sequentialIds } from './helpers'

const setup = () => {
  const repository = new InMemoryNotificationRepository()
  const onError = vi.fn()
  const route = handleRequest({
    createNotification: createNotification({ repository, queue: new RecordingQueue(), clock: fixedClock(), newId: sequentialIds() }),
    getNotification: getNotification({ repository }),
    onError,
  })
  return { route, onError }
}

const post = (body: unknown, headers: Record<string, string> = {}): HttpRequest => ({
  method: 'POST',
  path: '/notifications',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

describe('HTTP routes', () => {
  it('accepts a notification with 202 and its status location', async () => {
    const { route } = setup()

    const response = await route(post(emailInput))

    expect(response.statusCode).toBe(202)
    expect(response.headers.Location).toBe('/notifications/id-1')
    expect(JSON.parse(response.body)).toEqual({
      id: 'id-1',
      channel: 'email',
      status: 'queued',
      attempts: 0,
      createdAt: '2026-01-15T12:00:00.000Z',
      updatedAt: '2026-01-15T12:00:00.000Z',
    })
  })

  it('answers a replayed request with 200 and the original notification', async () => {
    const { route } = setup()

    await route(post(emailInput, { 'idempotency-key': 'order-42-shipped' }))
    const replay = await route(post(emailInput, { 'idempotency-key': 'order-42-shipped' }))

    expect(replay.statusCode).toBe(200)
    expect(replay.headers['Idempotent-Replayed']).toBe('true')
    expect(JSON.parse(replay.body).id).toBe('id-1')
  })

  it('returns the delivery status without the message content', async () => {
    const { route } = setup()
    await route(post(emailInput))

    const response = await route({ method: 'GET', path: '/notifications/id-1', headers: {} })

    expect(response.statusCode).toBe(200)
    expect(response.body).not.toContain(emailInput.to)
  })

  it.each([
    ['invalid JSON', post('{nope'), 400],
    ['invalid fields', post({ channel: 'email' }), 400],
    ['wrong content type', { ...post(emailInput), headers: { 'content-type': 'text/plain' } }, 415],
    ['oversized body', post({ ...emailInput, body: 'x'.repeat(300 * 1024) }), 413],
    ['unknown notification', { method: 'GET', path: '/notifications/nope', headers: {} }, 404],
    ['unknown path', { method: 'GET', path: '/elsewhere', headers: {} }, 404],
    ['wrong method', { method: 'DELETE', path: '/notifications/id-1', headers: {} }, 405],
  ] as const)('answers %s with %i', async (_case, request, status) => {
    const { route } = setup()
    expect((await route(request)).statusCode).toBe(status)
  })

  it('hides unexpected errors behind a 500 and reports them', async () => {
    const onError = vi.fn()
    const route = handleRequest({
      createNotification: async () => {
        throw new Error('DynamoDB is down')
      },
      getNotification: async () => undefined,
      onError,
    })

    const response = await route(post(emailInput))

    expect(response.statusCode).toBe(500)
    expect(response.body).not.toContain('DynamoDB')
    expect(onError).toHaveBeenCalledOnce()
  })
})
