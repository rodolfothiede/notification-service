import type { SQSBatchResponse, SQSEvent } from 'aws-lambda'
import type { DeliveryOutcome } from '../application/deliver-notification'
import type { QueueMessage } from '../infrastructure/sqs-notification-queue'

export interface BatchHooks {
  onOutcome?: (notificationId: string, outcome: DeliveryOutcome) => void
  onRetry?: (notificationId: string, error: unknown) => void
  onInvalidMessage?: (messageId: string) => void
}

const parseMessage = (body: string): QueueMessage | undefined => {
  try {
    const data = JSON.parse(body) as Partial<QueueMessage>
    return typeof data.notificationId === 'string' ? { notificationId: data.notificationId } : undefined
  } catch {
    return undefined
  }
}

/**
 * Processes an SQS batch with partial failures: only the messages that failed
 * are reported back, so SQS retries those and deletes the rest. Requires
 * `reportBatchItemFailures` on the event source mapping.
 */
export const processBatch = async (
  event: SQSEvent,
  deliver: (notificationId: string, attempt: number) => Promise<DeliveryOutcome>,
  hooks: BatchHooks = {},
): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchResponse['batchItemFailures'] = []

  // Messages are independent, so they are delivered concurrently
  await Promise.all(
    event.Records.map(async (record) => {
      const message = parseMessage(record.body)
      if (!message) {
        // Retrying cannot fix a malformed message; drop it instead of looping
        hooks.onInvalidMessage?.(record.messageId)
        return
      }
      const attempt = Number(record.attributes.ApproximateReceiveCount) || 1
      try {
        // Awaited on its own line: inside `hooks.onOutcome?.(...)` it would be skipped when there is no hook
        const outcome = await deliver(message.notificationId, attempt)
        hooks.onOutcome?.(message.notificationId, outcome)
      } catch (error) {
        hooks.onRetry?.(message.notificationId, error)
        batchItemFailures.push({ itemIdentifier: record.messageId })
      }
    }),
  )

  return { batchItemFailures }
}
