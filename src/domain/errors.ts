/** The request is invalid; the client must fix it before retrying. */
export class ValidationError extends Error {
  override readonly name = 'ValidationError'

  constructor(
    message: string,
    readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message)
  }
}

/**
 * Delivery failed in a way that retrying will not fix (an address the provider
 * rejects, a webhook answering 4xx). The notification is marked as failed at once.
 */
export class PermanentDeliveryError extends Error {
  override readonly name = 'PermanentDeliveryError'
}

/**
 * Delivery failed for a reason that may go away (timeouts, throttling, 5xx).
 * The message goes back to the queue and is retried.
 */
export class TransientDeliveryError extends Error {
  override readonly name = 'TransientDeliveryError'
}
