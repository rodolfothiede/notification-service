import type { SQSEvent, SQSRecord } from 'aws-lambda'
import { describe, expect, it, vi } from 'vitest'
import { processBatch } from '../../src/handlers/process-batch'

const record = (messageId: string, body: string, receiveCount = '1'): SQSRecord =>
  ({ messageId, body, attributes: { ApproximateReceiveCount: receiveCount } }) as unknown as SQSRecord

const event = (...records: SQSRecord[]): SQSEvent => ({ Records: records })

describe('processBatch', () => {
  it('reports only the messages that must be retried', async () => {
    const deliver = vi.fn(async (id: string) => {
      if (id === 'n-2') throw new Error('timeout')
      return { result: 'sent' as const }
    })

    const response = await processBatch(
      event(record('m-1', '{"notificationId":"n-1"}'), record('m-2', '{"notificationId":"n-2"}', '3')),
      deliver,
    )

    expect(response.batchItemFailures).toEqual([{ itemIdentifier: 'm-2' }])
    expect(deliver).toHaveBeenCalledWith('n-2', 3)
  })

  it('drops malformed messages instead of retrying them forever', async () => {
    const onInvalidMessage = vi.fn()
    const deliver = vi.fn()

    const response = await processBatch(event(record('m-1', 'not json'), record('m-2', '{"other":1}')), deliver, {
      onInvalidMessage,
    })

    expect(response.batchItemFailures).toEqual([])
    expect(deliver).not.toHaveBeenCalled()
    expect(onInvalidMessage).toHaveBeenCalledTimes(2)
  })
})
