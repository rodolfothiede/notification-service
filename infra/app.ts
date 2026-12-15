import { App } from 'aws-cdk-lib'
import { NotificationStack } from './notification-stack'

const app = new App()

// Settings come from CDK context: `cdk deploy -c emailFrom=... -c webhookSecretParameter=...`
const context = (key: string): string | undefined => app.node.tryGetContext(key)
const required = (key: string): string => {
  const value = context(key)
  if (!value) throw new Error(`Missing CDK context value "${key}". Pass it with -c ${key}=...`)
  return value
}

new NotificationStack(app, context('stackName') ?? 'NotificationService', {
  emailFrom: required('emailFrom'),
  webhookSecretParameter: required('webhookSecretParameter'),
  alarmEmail: context('alarmEmail'),
  retainData: context('retainData') === 'true',
  env: { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION },
})
