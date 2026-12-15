import { isIP } from 'node:net'

export interface WebhookUrlPolicy {
  /** Allow http:// and private or loopback hosts. Only for local development. */
  allowPrivateNetworks?: boolean
}

const PRIVATE_IPV4 = [
  /^10\./,
  /^127\./,
  /^169\.254\./, // link-local, includes the cloud metadata endpoint
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  /^0\./,
]

export const isPrivateAddress = (host: string): boolean => {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase()
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.internal')) return true
  const version = isIP(bare)
  if (version === 4) return PRIVATE_IPV4.some((range) => range.test(bare))
  if (version === 6) {
    // ::ffff: covers IPv4-mapped addresses such as [::ffff:127.0.0.1]
    return (
      bare === '::1' ||
      bare === '::' ||
      bare.startsWith('::ffff:') ||
      bare.startsWith('fc') ||
      bare.startsWith('fd') ||
      bare.startsWith('fe80')
    )
  }
  return false
}

/**
 * Basic protection against server-side request forgery: webhooks must be public
 * HTTPS endpoints, so the service cannot be used to reach internal addresses.
 * Hostnames are not resolved here (this check also runs in the API, on user
 * input); the webhook sender resolves them again right before each request.
 */
export const checkWebhookUrl = (value: string, policy: WebhookUrlPolicy = {}): string | undefined => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return 'must be a valid URL'
  }
  if (url.username || url.password) return 'must not contain credentials'
  if (policy.allowPrivateNetworks) {
    return url.protocol === 'https:' || url.protocol === 'http:' ? undefined : 'must use http or https'
  }
  if (url.protocol !== 'https:') return 'must use https'
  if (isPrivateAddress(url.hostname)) return 'must point to a public host'
  return undefined
}
