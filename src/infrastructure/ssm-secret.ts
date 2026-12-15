import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm'

/**
 * Reads a SecureString parameter once and keeps it in memory for `ttlMs`, so a
 * warm Lambda does not call SSM for every message but still picks up a rotated
 * secret within a few minutes.
 */
export const ssmSecret = (client: SSMClient, name: string, ttlMs = 5 * 60 * 1000) => {
  let cached: { value: string; expires: number } | undefined

  return async (): Promise<string> => {
    if (cached && cached.expires > Date.now()) return cached.value
    const { Parameter } = await client.send(new GetParameterCommand({ Name: name, WithDecryption: true }))
    if (!Parameter?.Value) throw new Error(`SSM parameter ${name} is empty`)
    cached = { value: Parameter.Value, expires: Date.now() + ttlMs }
    return cached.value
  }
}
