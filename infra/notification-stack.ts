import { fileURLToPath } from 'node:url'
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib'
import { HttpApi, HttpMethod } from 'aws-cdk-lib/aws-apigatewayv2'
import { HttpIamAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers'
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations'
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch'
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions'
import { AttributeType, Billing, TableV2 } from 'aws-cdk-lib/aws-dynamodb'
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam'
import { Architecture, LoggingFormat, Runtime } from 'aws-cdk-lib/aws-lambda'
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources'
import { NodejsFunction, OutputFormat, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs'
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs'
import { Topic } from 'aws-cdk-lib/aws-sns'
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions'
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs'
import type { Construct } from 'constructs'

export interface NotificationStackProps extends StackProps {
  /** Verified SES identity used as sender, e.g. "notifications@example.com" */
  emailFrom: string
  /** Name of an existing SSM SecureString parameter holding the webhook signing secret */
  webhookSecretParameter: string
  /** Where to send an alert when messages land in the dead-letter queue (optional) */
  alarmEmail?: string
  /** Delivery attempts before a message moves to the dead-letter queue */
  maxAttempts?: number
  /** Upper bound of concurrent workers: protects SES and webhook receivers from bursts */
  maxConcurrency?: number
  /** Keep the table when the stack is deleted (use in production) */
  retainData?: boolean
}

const source = (file: string) => fileURLToPath(new URL(`../src/handlers/${file}`, import.meta.url))

export class NotificationStack extends Stack {
  constructor(scope: Construct, id: string, props: NotificationStackProps) {
    super(scope, id, props)

    const maxAttempts = props.maxAttempts ?? 5
    const workerTimeout = Duration.seconds(30)
    const retentionDays = 30

    // ---------- Storage ----------

    const table = new TableV2(this, 'Notifications', {
      partitionKey: { name: 'pk', type: AttributeType.STRING },
      billing: Billing.onDemand(),
      timeToLiveAttribute: 'expiresAt',
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: props.retainData ?? false },
      removalPolicy: props.retainData ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
    })

    // ---------- Queues ----------

    const deadLetterQueue = new Queue(this, 'DeadLetterQueue', {
      retentionPeriod: Duration.days(14),
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    })

    const queue = new Queue(this, 'DeliveryQueue', {
      // AWS recommends at least six times the function timeout for SQS event sources
      visibilityTimeout: Duration.seconds(workerTimeout.toSeconds() * 6),
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: maxAttempts },
    })

    // ---------- Functions ----------

    const common: NodejsFunctionProps = {
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      memorySize: 256,
      loggingFormat: LoggingFormat.JSON,
      bundling: {
        format: OutputFormat.ESM,
        minify: true,
        sourceMap: true,
        target: 'node24',
        // Lets ESM bundles use packages that still call require()
        banner: "import { createRequire } from 'module';const require = createRequire(import.meta.url);",
      },
      environment: {
        TABLE_NAME: table.tableName,
        RETENTION_DAYS: String(retentionDays),
        NODE_OPTIONS: '--enable-source-maps',
      },
    }

    const api = new NodejsFunction(this, 'ApiFunction', {
      ...common,
      entry: source('api.ts'),
      timeout: Duration.seconds(10),
      logGroup: new LogGroup(this, 'ApiLogs', { retention: RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
      environment: { ...common.environment, QUEUE_URL: queue.queueUrl },
    })
    table.grantReadWriteData(api)
    queue.grantSendMessages(api)

    const worker = new NodejsFunction(this, 'WorkerFunction', {
      ...common,
      entry: source('worker.ts'),
      timeout: workerTimeout,
      logGroup: new LogGroup(this, 'WorkerLogs', { retention: RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
      environment: {
        ...common.environment,
        MAX_ATTEMPTS: String(maxAttempts),
        EMAIL_FROM: props.emailFrom,
        WEBHOOK_SECRET_PARAMETER: props.webhookSecretParameter,
        WEBHOOK_TIMEOUT_MS: '5000',
      },
    })
    table.grantReadWriteData(worker)
    worker.addEventSource(
      new SqsEventSource(queue, {
        batchSize: 10,
        maxBatchingWindow: Duration.seconds(1),
        reportBatchItemFailures: true,
        maxConcurrency: props.maxConcurrency ?? 5,
      }),
    )

    // Sending is limited to the configured sender identity, not any address in the account
    const senderDomain = props.emailFrom.split('@')[1]
    worker.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ses:SendEmail'],
        resources: [
          this.formatArn({ service: 'ses', resource: 'identity', resourceName: props.emailFrom }),
          this.formatArn({ service: 'ses', resource: 'identity', resourceName: senderDomain }),
        ],
      }),
    )
    worker.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ssm:GetParameter'],
        resources: [
          this.formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: props.webhookSecretParameter.replace(/^\//, ''),
          }),
        ],
      }),
    )

    // ---------- HTTP API ----------

    // Callers sign requests with AWS credentials (SigV4): no public, anonymous access
    const httpApi = new HttpApi(this, 'HttpApi', {
      description: 'Notification service',
      defaultAuthorizer: new HttpIamAuthorizer(),
      createDefaultStage: false,
    })
    httpApi.addStage('DefaultStage', {
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 20, burstLimit: 40 },
    })
    const integration = new HttpLambdaIntegration('ApiIntegration', api)
    httpApi.addRoutes({ path: '/notifications', methods: [HttpMethod.POST], integration })
    httpApi.addRoutes({ path: '/notifications/{id}', methods: [HttpMethod.GET], integration })

    // ---------- Alerting ----------

    const dlqAlarm = new Alarm(this, 'DeadLetterQueueAlarm', {
      alarmDescription: 'Notifications failed every delivery attempt and are waiting in the dead-letter queue',
      metric: deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
      threshold: 0,
      comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: TreatMissingData.NOT_BREACHING,
    })
    if (props.alarmEmail) {
      const topic = new Topic(this, 'AlarmTopic')
      topic.addSubscription(new EmailSubscription(props.alarmEmail))
      dlqAlarm.addAlarmAction(new SnsAction(topic))
    }

    // ---------- Outputs ----------

    new CfnOutput(this, 'ApiUrl', { value: httpApi.apiEndpoint })
    new CfnOutput(this, 'TableName', { value: table.tableName })
    new CfnOutput(this, 'DeliveryQueueUrl', { value: queue.queueUrl })
    new CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetterQueue.queueUrl })
  }
}
