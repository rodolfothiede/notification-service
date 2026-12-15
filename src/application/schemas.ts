import { z } from 'zod'
import { checkWebhookUrl, type WebhookUrlPolicy } from '../domain/webhook-url'

/** Request body of POST /notifications */
export const createNotificationSchema = (policy: WebhookUrlPolicy = {}) =>
  z.discriminatedUnion('channel', [
    z.object({
      channel: z.literal('email'),
      to: z.email().max(254),
      subject: z.string().trim().min(1).max(200),
      body: z.string().min(1).max(100_000),
    }),
    z.object({
      channel: z.literal('webhook'),
      url: z
        .string()
        .max(2048)
        .superRefine((value, ctx) => {
          const problem = checkWebhookUrl(value, policy)
          if (problem) ctx.addIssue({ code: 'custom', message: `url ${problem}` })
        }),
      payload: z.record(z.string(), z.unknown()),
    }),
  ])

export type CreateNotificationInput = z.infer<ReturnType<typeof createNotificationSchema>>

/** Idempotency keys are opaque strings chosen by the client, e.g. a UUID */
export const idempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_\-:.]+$/, 'may only contain letters, digits and _ - : .')
