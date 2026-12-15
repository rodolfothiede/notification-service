import { SendEmailCommand, type SESv2Client } from '@aws-sdk/client-sesv2'
import type { ChannelSender } from '../application/ports'
import { PermanentDeliveryError, TransientDeliveryError } from '../domain/errors'
import type { EmailMessage } from '../domain/notification'

/** SES errors that mean the email can never be sent as it is */
const PERMANENT_ERRORS = new Set([
  'MessageRejected',
  'BadRequestException',
  'MailFromDomainNotVerifiedException',
  'AccountSuspendedException',
  'SendingPausedException',
  'NotFoundException',
])

export class SesEmailSender implements ChannelSender<EmailMessage> {
  constructor(
    private readonly client: SESv2Client,
    private readonly fromAddress: string,
  ) {}

  async send(message: EmailMessage, notificationId: string): Promise<void> {
    try {
      await this.client.send(
        new SendEmailCommand({
          FromEmailAddress: this.fromAddress,
          Destination: { ToAddresses: [message.to] },
          Content: {
            Simple: {
              Subject: { Data: message.subject, Charset: 'UTF-8' },
              Body: { Text: { Data: message.body, Charset: 'UTF-8' } },
              Headers: [{ Name: 'X-Notification-Id', Value: notificationId }],
            },
          },
        }),
      )
    } catch (error) {
      const name = error instanceof Error ? error.name : ''
      const reason = `SES ${name || 'error'}: ${error instanceof Error ? error.message : String(error)}`
      throw PERMANENT_ERRORS.has(name) ? new PermanentDeliveryError(reason) : new TransientDeliveryError(reason)
    }
  }
}
