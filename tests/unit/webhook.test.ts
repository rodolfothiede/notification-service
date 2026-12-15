import { describe, expect, it, vi } from 'vitest'
import { PermanentDeliveryError, TransientDeliveryError } from '../../src/domain/errors'
import { checkWebhookUrl } from '../../src/domain/webhook-url'
import { signWebhook, WebhookSender } from '../../src/infrastructure/webhook-sender'
import { webhookInput } from './helpers'

describe('checkWebhookUrl', () => {
  it.each(['https://hooks.example.com/x', 'https://8.8.8.8/hook'])('accepts %s', (url) => {
    expect(checkWebhookUrl(url)).toBeUndefined()
  })

  it.each([
    ['http://hooks.example.com', 'must use https'],
    ['https://localhost/hook', 'must point to a public host'],
    ['https://127.0.0.1/hook', 'must point to a public host'],
    ['https://10.0.0.5/hook', 'must point to a public host'],
    ['https://172.20.1.1/hook', 'must point to a public host'],
    ['https://192.168.1.10/hook', 'must point to a public host'],
    ['https://169.254.169.254/latest', 'must point to a public host'],
    ['https://[::1]/hook', 'must point to a public host'],
    ['https://[::ffff:127.0.0.1]/hook', 'must point to a public host'],
    ['https://user:pass@hooks.example.com', 'must not contain credentials'],
    ['not a url', 'must be a valid URL'],
  ])('rejects %s', (url, reason) => {
    expect(checkWebhookUrl(url)).toBe(reason)
  })

  it('allows local addresses only when the policy says so', () => {
    expect(checkWebhookUrl('http://localhost:4000/hook', { allowPrivateNetworks: true })).toBeUndefined()
  })
})

describe('WebhookSender', () => {
  const now = () => new Date('2026-01-15T12:00:00Z')

  const sender = (response: Response | Error) => {
    const fetch = vi.fn(async () => {
      if (response instanceof Error) throw response
      return response
    })
    return {
      fetch,
      sender: new WebhookSender({
        getSecret: async () => 'shh',
        fetch: fetch as typeof globalThis.fetch,
        now,
        resolve: async (host) => (host === 'rebind.example.com' ? ['127.0.0.1'] : ['93.184.215.14']),
      }),
    }
  }

  it('posts the payload with a verifiable signature', async () => {
    const { fetch, sender: webhook } = sender(new Response(null, { status: 204 }))

    await webhook.send(webhookInput, 'n-1')

    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    const headers = init.headers as Record<string, string>
    expect(url).toBe(webhookInput.url)
    expect(init.redirect).toBe('manual')
    expect(init.body).toBe(JSON.stringify({ id: 'n-1', payload: { orderId: 42 } }))
    expect(headers['X-Timestamp']).toBe('1768478400')
    expect(headers['X-Signature']).toBe(signWebhook('shh', '1768478400', init.body as string))
  })

  it.each([400, 404, 410, 301])('treats %i as permanent', async (status) => {
    await expect(sender(new Response(null, { status })).sender.send(webhookInput, 'n-1')).rejects.toBeInstanceOf(
      PermanentDeliveryError,
    )
  })

  it.each([500, 503, 429, 408])('treats %i as transient', async (status) => {
    await expect(sender(new Response(null, { status })).sender.send(webhookInput, 'n-1')).rejects.toBeInstanceOf(
      TransientDeliveryError,
    )
  })

  it('treats network errors as transient', async () => {
    await expect(sender(new TypeError('fetch failed')).sender.send(webhookInput, 'n-1')).rejects.toBeInstanceOf(
      TransientDeliveryError,
    )
  })

  it('refuses hostnames that resolve to a private address', async () => {
    const { fetch, sender: webhook } = sender(new Response(null, { status: 200 }))
    await expect(webhook.send({ ...webhookInput, url: 'https://rebind.example.com/x' }, 'n-1')).rejects.toThrow(
      'resolves to a private address',
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('refuses to call a private address even if one was stored', async () => {
    const { fetch, sender: webhook } = sender(new Response(null, { status: 200 }))
    await expect(webhook.send({ ...webhookInput, url: 'https://10.0.0.1/x' }, 'n-1')).rejects.toBeInstanceOf(
      PermanentDeliveryError,
    )
    expect(fetch).not.toHaveBeenCalled()
  })
})
