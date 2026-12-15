import type { CreateNotificationResult } from '../application/create-notification'
import { toView, type NotificationView } from '../application/get-notification'
import { ValidationError } from '../domain/errors'

export interface HttpRequest {
  method: string
  path: string
  /** Header names in lower case */
  headers: Record<string, string | undefined>
  body?: string
}

export interface HttpResponse {
  statusCode: number
  headers: Record<string, string>
  body: string
}

export interface RouteDeps {
  createNotification: (body: unknown, idempotencyKey?: string) => Promise<CreateNotificationResult>
  getNotification: (id: string) => Promise<NotificationView | undefined>
  /** Called with errors that end in a 500, so the adapter can log them */
  onError?: (error: unknown) => void
}

const MAX_BODY_BYTES = 256 * 1024

const json = (statusCode: number, data: unknown, headers: Record<string, string> = {}): HttpResponse => ({
  statusCode,
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(data),
})

const problem = (statusCode: number, error: string, details?: unknown) =>
  json(statusCode, details === undefined ? { error } : { error, details })

/**
 * Framework-free router for the two endpoints:
 *   POST /notifications       accept a notification (202, or 200 when replayed)
 *   GET  /notifications/{id}  delivery status
 * Both the Lambda handler and the local server translate their requests into this shape.
 */
export const handleRequest =
  (deps: RouteDeps) =>
  async (request: HttpRequest): Promise<HttpResponse> => {
    try {
      const path = request.path.replace(/\/+$/, '')

      if (path === '/notifications') {
        if (request.method !== 'POST') return problem(405, 'Method not allowed')
        if (!request.headers['content-type']?.startsWith('application/json')) {
          return problem(415, 'Content-Type must be application/json')
        }
        if (Buffer.byteLength(request.body ?? '') > MAX_BODY_BYTES) return problem(413, 'Body too large')

        let body: unknown
        try {
          body = JSON.parse(request.body ?? '')
        } catch {
          return problem(400, 'Body is not valid JSON')
        }

        const { notification, replayed } = await deps.createNotification(body, request.headers['idempotency-key'])
        return json(replayed ? 200 : 202, toView(notification), {
          Location: `/notifications/${notification.id}`,
          ...(replayed ? { 'Idempotent-Replayed': 'true' } : {}),
        })
      }

      const match = /^\/notifications\/([A-Za-z0-9-]{1,64})$/.exec(path)
      if (match) {
        if (request.method !== 'GET') return problem(405, 'Method not allowed')
        const view = await deps.getNotification(match[1]!)
        return view ? json(200, view) : problem(404, 'Notification not found')
      }

      return problem(404, 'Not found')
    } catch (error) {
      if (error instanceof ValidationError) return problem(400, error.message, error.issues)
      deps.onError?.(error)
      return problem(500, 'Internal error')
    }
  }
