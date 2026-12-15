import { App } from 'aws-cdk-lib'
import { Match, Template } from 'aws-cdk-lib/assertions'
import { beforeAll, describe, expect, it } from 'vitest'
import { NotificationStack } from '../../infra/notification-stack'

// Synthesizes the CloudFormation template without deploying anything
let template: Template

beforeAll(() => {
  const app = new App()
  const stack = new NotificationStack(app, 'Test', {
    emailFrom: 'notifications@example.com',
    webhookSecretParameter: '/notification-service/webhook-secret',
    alarmEmail: 'oncall@example.com',
  })
  template = Template.fromStack(stack)
})

describe('NotificationStack', () => {
  it('sends messages to a dead-letter queue after five attempts', () => {
    template.hasResourceProperties('AWS::SQS::Queue', {
      VisibilityTimeout: 180,
      RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() },
    })
  })

  it('reports partial batch failures and caps worker concurrency', () => {
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
      FunctionResponseTypes: ['ReportBatchItemFailures'],
      ScalingConfig: { MaximumConcurrency: 5 },
    })
  })

  it('runs both functions on Node.js 24 and ARM', () => {
    const functions = template.findResources('AWS::Lambda::Function', {
      Properties: { Runtime: 'nodejs24.x', Architectures: ['arm64'] },
    })
    expect(Object.keys(functions)).toHaveLength(2)
  })

  it('requires IAM authentication on every route', () => {
    const routes = template.findResources('AWS::ApiGatewayV2::Route')
    expect(Object.values(routes).map((route) => route.Properties.RouteKey).sort()).toEqual([
      'GET /notifications/{id}',
      'POST /notifications',
    ])
    for (const route of Object.values(routes)) expect(route.Properties.AuthorizationType).toBe('AWS_IAM')
  })

  it('throttles the API', () => {
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      StageName: '$default',
      DefaultRouteSettings: { ThrottlingRateLimit: 20, ThrottlingBurstLimit: 40 },
    })
  })

  it('expires old items with TTL', () => {
    template.hasResourceProperties('AWS::DynamoDB::GlobalTable', {
      TimeToLiveSpecification: { AttributeName: 'expiresAt', Enabled: true },
    })
  })

  it('only lets the worker send from the configured identity', () => {
    template.hasResourceProperties('AWS::IAM::Policy', {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: 'ses:SendEmail',
            Resource: Match.arrayWith([Match.objectLike({ 'Fn::Join': Match.arrayWith([Match.arrayWith([':identity/notifications@example.com'])]) })]),
          }),
        ]),
      },
    })
  })

  it('alarms by email when messages reach the dead-letter queue', () => {
    template.hasResourceProperties('AWS::CloudWatch::Alarm', {
      Threshold: 0,
      ComparisonOperator: 'GreaterThanThreshold',
      AlarmActions: [Match.anyValue()],
    })
    template.hasResourceProperties('AWS::SNS::Subscription', { Protocol: 'email', Endpoint: 'oncall@example.com' })
  })
})
