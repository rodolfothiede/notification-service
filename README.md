# notification-service

A serverless notification service for AWS that sends **emails** (Amazon SES) and **signed webhooks**, built to be reliable under retries, failures and traffic bursts. The infrastructure is defined with **AWS CDK** (TypeScript → CloudFormation).

It is meant as a reference and a starting point: small enough to read in one sitting, but with the pieces a production service needs.

```mermaid
flowchart LR
    C[Client service] -- "POST /notifications<br/>SigV4 + Idempotency-Key" --> G[API Gateway<br/>HTTP API]
    G --> A[API Lambda]
    A -- store --> D[(DynamoDB)]
    A -- enqueue id --> Q[SQS delivery queue]
    Q --> W[Worker Lambda]
    W -- status --> D
    W --> SES[Amazon SES]
    W --> H[Webhook receiver]
    Q -. after 5 failed attempts .-> DLQ[Dead-letter queue]
    DLQ -.-> AL[CloudWatch alarm → email]
```

## What it shows

| Concern | How it is handled |
| --- | --- |
| **Duplicate requests** | Clients send an `Idempotency-Key`. The key and the notification are written in one DynamoDB transaction, so a retried request returns the original notification (`200`, `Idempotent-Replayed: true`) instead of sending twice. |
| **Duplicate queue messages** | SQS delivers at least once. The worker checks the stored status first and skips notifications already sent. |
| **Retries** | Transient errors (timeouts, throttling, 5xx, 429) make the message visible again and SQS retries it, up to 5 attempts. |
| **Errors that retrying won't fix** | Permanent errors (an address SES rejects, a webhook answering 4xx) mark the notification as `failed` right away, with no retries. |
| **Poison messages** | After the last attempt the message moves to a dead-letter queue, and a CloudWatch alarm sends an email. |
| **Partial batch failures** | The worker reports only the failed messages of a batch (`ReportBatchItemFailures`), so one bad message does not retry the other nine. |
| **Bursts** | The API is throttled (20 req/s, burst 40) and worker concurrency is capped (5), which protects SES quotas and webhook receivers. |
| **Authentication** | Every route requires AWS IAM (SigV4). There is no anonymous access. |
| **Webhook security** | Each request is signed with HMAC-SHA256 using a secret from SSM Parameter Store. URLs must be public HTTPS: private, loopback and metadata addresses are rejected and redirects are not followed, which blocks SSRF. |
| **Least privilege** | The worker can only send from the configured SES identity and read one SSM parameter. |
| **Data retention** | Notifications and idempotency keys expire after 30 days through DynamoDB TTL. The status endpoint never returns the message content. |
| **Observability** | Structured JSON logs and CloudWatch metrics (`NotificationsSent`, `NotificationsFailed`, `DeliveryRetries`) through Powertools for AWS Lambda. |

## Architecture of the code

The core does not depend on AWS (hexagonal architecture / ports and adapters):

```
src/
  domain/          Notification model, error types, webhook URL policy
  application/     Use cases (create, deliver, get) and the ports they need
  infrastructure/  Adapters: DynamoDB, SQS, SES, webhooks, SSM, in-memory versions
  http/            Framework-free router shared by Lambda and the local server
  handlers/        Lambda entry points: API and SQS worker
  local/           Local development server
infra/             CDK app and stack
tests/             Unit tests and CloudFormation template assertions
```

Swapping SES for another provider, or SQS for another queue, means writing one adapter. The use cases and their tests stay the same.

## API

### `POST /notifications`

```http
POST /notifications
Content-Type: application/json
Idempotency-Key: order-42-shipped

{ "channel": "email", "to": "ana@example.com", "subject": "Your order shipped", "body": "It is on its way." }
```

```json
{ "channel": "webhook", "url": "https://hooks.example.com/orders", "payload": { "orderId": 42 } }
```

| Status | Meaning |
| --- | --- |
| `202` | Accepted and queued. `Location` points to the status endpoint. |
| `200` | Same `Idempotency-Key` as an earlier request: the original notification is returned. |
| `400` | Invalid body or header; `details` lists every problem. |
| `413` / `415` | Body over 256 KB / not JSON. |

`Idempotency-Key` is optional: 8–128 characters from `A-Z a-z 0-9 _ - : .`, for example a UUID.

### `GET /notifications/{id}`

```json
{
  "id": "f0e792bc-490b-4e85-9f9f-6ab46dbecbd1",
  "channel": "webhook",
  "status": "sent",
  "attempts": 3,
  "createdAt": "2026-12-15T02:50:10.381Z",
  "updatedAt": "2026-12-15T02:50:13.430Z"
}
```

`status` is `queued`, `sent` or `failed`. On failures, `lastError` explains the last error.

### Verifying webhooks

Each webhook is a `POST` with a JSON body `{ "id": ..., "payload": ... }` and these headers:

- `X-Notification-Id`: the notification id, useful to deduplicate.
- `X-Timestamp`: Unix seconds.
- `X-Signature`: `sha256=` + HMAC-SHA256 of `<timestamp>.<raw body>` with the shared secret.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto'

const isValid = (secret: string, timestamp: string, rawBody: string, signature: string) => {
  const expected = `sha256=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`
  const fresh = Math.abs(Date.now() / 1000 - Number(timestamp)) < 300 // reject replays older than 5 minutes
  return fresh && expected.length === signature.length && timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
}
```

Answer with any `2xx` to confirm delivery. `408`, `429` and `5xx` are retried; other statuses are not.

## Running it locally

No AWS account and no Docker needed. The local server wires the same use cases to in-memory adapters. Emails are printed to the console, webhooks are really sent (including to `http://localhost`), and the queue is simulated with retries and backoff.

```bash
nvm use        # Node.js 24
npm install
npm run dev    # http://localhost:3000
```

```bash
curl -i -X POST localhost:3000/notifications \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: demo-0001' \
  -d '{"channel":"email","to":"ana@example.com","subject":"Hi","body":"Hello from the local server"}'
```

Locally, webhooks are signed with `WEBHOOK_SECRET` (default `local-development-secret`).

## Tests

```bash
npm test          # unit tests + CloudFormation template assertions
npm run lint
npm run typecheck
```

The infrastructure tests synthesize the stack and check the template: retry and dead-letter settings, IAM-only routes, throttling, TTL, least-privilege policies and the alarm. Nothing is deployed. CI runs all of this on every push, plus `cdk synth`.

## Deploying to AWS

1. **Verify a sender in SES**, either a domain or a single address, and leave the SES sandbox if you need to email unverified recipients.
2. **Create the webhook secret** in SSM Parameter Store. CloudFormation cannot create SecureString parameters, so this step is manual:

   ```bash
   aws ssm put-parameter --type SecureString \
     --name /notification-service/webhook-secret \
     --value "$(openssl rand -hex 32)"
   ```

3. **Deploy**:

   ```bash
   npx cdk bootstrap   # once per account and region
   npx cdk deploy \
     -c emailFrom=notifications@your-domain.com \
     -c webhookSecretParameter=/notification-service/webhook-secret \
     -c alarmEmail=you@your-domain.com   # optional
   ```

   Add `-c retainData=true` in production to keep the table, with point-in-time recovery, if the stack is deleted.

4. **Call it** with any AWS credentials allowed to `execute-api:Invoke`:

   ```bash
   curl -X POST "$API_URL/notifications" \
     --aws-sigv4 "aws:amz:$AWS_REGION:execute-api" \
     --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
     -H "x-amz-security-token: $AWS_SESSION_TOKEN" \
     -H 'Content-Type: application/json' \
     -d '{"channel":"email","to":"ana@example.com","subject":"Hi","body":"Hello"}'
   ```

Remove everything with `npx cdk destroy`.

### Cost

Everything is pay-per-use (Lambda, API Gateway, SQS, DynamoDB on-demand, SES), so an idle deployment costs close to nothing. The CloudWatch alarm is a small fixed monthly charge. Check current AWS pricing for your region before deploying.

## Design notes and limits

- **Only the id travels through the queue.** DynamoDB is the source of truth, and message contents never sit in SQS.
- **Replays return the original.** A reused `Idempotency-Key` returns the first notification even if the new body differs. Use a new key for a new notification.
- **SSRF protection is checked twice.** The API checks the URL itself. Right before each request, the worker resolves the hostname and refuses private addresses, which covers public names that point to internal IPs. A DNS answer that changes between that check and the connection is still possible in theory. The worker runs outside a VPC, so it has no route to your private networks either way.
- **Delivery is at least once.** In rare cases, such as a crash right after SES accepts an email and before the status is saved, a message can be sent twice. Webhook receivers can deduplicate with `X-Notification-Id`.

## License

MIT
