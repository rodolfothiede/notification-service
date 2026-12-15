import { createHmac } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import type { ChannelSender } from '../application/ports'
import { PermanentDeliveryError, TransientDeliveryError } from '../domain/errors'
import type { WebhookMessage } from '../domain/notification'
import { checkWebhookUrl, isPrivateAddress, type WebhookUrlPolicy } from '../domain/webhook-url'

export interface WebhookSenderOptions {
  /** Shared secret used to sign every request */
  getSecret: () => Promise<string>
  timeoutMs?: number
  policy?: WebhookUrlPolicy
  fetch?: typeof fetch
  now?: () => Date
  /** Resolves a hostname to its IP addresses; replaceable in tests */
  resolve?: (hostname: string) => Promise<string[]>
}

const resolveAll = async (hostname: string): Promise<string[]> =>
  (await lookup(hostname, { all: true })).map((entry) => entry.address)

/**
 * Signature sent in `X-Signature`: HMAC-SHA256 of `<timestamp>.<body>` with the
 * shared secret. Receivers recompute it to check the request came from this
 * service, and reject old timestamps to stop replays.
 */
export const signWebhook = (secret: string, timestamp: string, body: string): string =>
  `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`

/** 408 and 429 are worth retrying; every other 4xx means the request itself is wrong */
const isRetryableStatus = (status: number) => status >= 500 || status === 408 || status === 429

export class WebhookSender implements ChannelSender<WebhookMessage> {
  private readonly fetch: typeof fetch
  private readonly now: () => Date
  private readonly resolve: (hostname: string) => Promise<string[]>

  constructor(private readonly options: WebhookSenderOptions) {
    this.fetch = options.fetch ?? globalThis.fetch
    this.now = options.now ?? (() => new Date())
    this.resolve = options.resolve ?? resolveAll
  }

  /**
   * A public hostname can still resolve to a private address (on purpose, or by
   * DNS rebinding), so the resolved addresses are checked too. Inside Lambda
   * this keeps requests away from the runtime API on 127.0.0.1.
   */
  private async assertPublicHost(url: string): Promise<void> {
    if (this.options.policy?.allowPrivateNetworks) return
    const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '')
    if (isIP(hostname)) return // literal IPs were already checked by checkWebhookUrl
    let addresses: string[]
    try {
      addresses = await this.resolve(hostname)
    } catch (error) {
      throw new TransientDeliveryError(`Could not resolve ${hostname}: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (addresses.some(isPrivateAddress)) throw new PermanentDeliveryError(`Webhook host ${hostname} resolves to a private address`)
  }

  async send(message: WebhookMessage, notificationId: string): Promise<void> {
    // Checked again here, not only in the API, in case a stored URL predates a policy change
    const problem = checkWebhookUrl(message.url, this.options.policy)
    if (problem) throw new PermanentDeliveryError(`Webhook url ${problem}`)
    await this.assertPublicHost(message.url)

    const body = JSON.stringify({ id: notificationId, payload: message.payload })
    const timestamp = Math.floor(this.now().getTime() / 1000).toString()
    const signature = signWebhook(await this.options.getSecret(), timestamp, body)

    let response: Response
    try {
      response = await this.fetch(message.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'notification-service',
          'X-Notification-Id': notificationId,
          'X-Timestamp': timestamp,
          'X-Signature': signature,
        },
        body,
        // Redirects could lead to an internal address, so they are not followed
        redirect: 'manual',
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5000),
      })
    } catch (error) {
      throw new TransientDeliveryError(`Webhook request failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (response.ok) return
    const reason = `Webhook answered ${response.status}`
    throw isRetryableStatus(response.status) ? new TransientDeliveryError(reason) : new PermanentDeliveryError(reason)
  }
}
