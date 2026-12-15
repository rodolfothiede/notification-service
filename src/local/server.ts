/**
 * Local development server: the same routes and use cases as in AWS, wired to
 * in-memory adapters. Emails are printed to the console, webhooks are really
 * sent (http://localhost is allowed here), and the queue is simulated with
 * retries and backoff. No AWS account or Docker needed.
 *
 *   npm run dev
 *   curl -X POST localhost:3000/notifications -H 'content-type: application/json' \
 *     -d '{"channel":"email","to":"ana@example.com","subject":"Hi","body":"Hello"}'
 */
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createNotification } from '../application/create-notification'
import { deliverNotification } from '../application/deliver-notification'
import { getNotification } from '../application/get-notification'
import type { NotificationQueue } from '../application/ports'
import { handleRequest } from '../http/routes'
import { ConsoleEmailSender, InMemoryNotificationRepository } from '../infrastructure/in-memory'
import { WebhookSender } from '../infrastructure/webhook-sender'

const port = Number(process.env.PORT ?? 3000)
const maxAttempts = 5
const webhookPolicy = { allowPrivateNetworks: true }

const repository = new InMemoryNotificationRepository()
const clock = { now: () => new Date() }

const deliver = deliverNotification({
  repository,
  clock,
  maxAttempts,
  senders: {
    email: new ConsoleEmailSender(),
    webhook: new WebhookSender({
      getSecret: async () => process.env.WEBHOOK_SECRET ?? 'local-development-secret',
      policy: webhookPolicy,
    }),
  },
})

/** Simulated SQS: delivers in the background and retries failures with exponential backoff */
const queue: NotificationQueue = {
  async enqueue(notificationId) {
    const attemptDelivery = (attempt: number) =>
      setTimeout(async () => {
        try {
          const outcome = await deliver(notificationId, attempt)
          console.log(`[worker] ${notificationId} attempt ${attempt}:`, outcome)
        } catch (error) {
          console.warn(`[worker] ${notificationId} attempt ${attempt} failed: ${(error as Error).message}`)
          if (attempt < maxAttempts) attemptDelivery(attempt + 1)
          else console.error(`[worker] ${notificationId} would now move to the dead-letter queue`)
        }
      }, attempt === 1 ? 0 : 500 * 2 ** (attempt - 1))
    attemptDelivery(1)
  },
}

const route = handleRequest({
  createNotification: createNotification({ repository, queue, clock, newId: randomUUID, webhookPolicy }),
  getNotification: getNotification({ repository }),
  onError: (error) => console.error(error),
})

createServer(async (req, res) => {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)

  const response = await route({
    method: req.method ?? 'GET',
    path: new URL(req.url ?? '/', 'http://localhost').pathname,
    headers: Object.fromEntries(
      Object.entries(req.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(', ') : value]),
    ),
    body: Buffer.concat(chunks).toString('utf8'),
  })

  res.writeHead(response.statusCode, response.headers).end(response.body)
  console.log(`${req.method} ${req.url} -> ${response.statusCode}`)
}).listen(port, () => console.log(`Notification service listening on http://localhost:${port}`))
