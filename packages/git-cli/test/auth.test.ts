import { describe, expect, it } from 'vitest'
import { withAuth } from '../src/exec.ts'

describe('withAuth', () => {
  it('sends HTTP credentials as one Authorization header through the environment, never the URL', async () => {
    const env = await withAuth({ httpBasic: { username: 'oauth2', password: 'glpat-test-0000' } }, async (e) => e)
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from('oauth2:glpat-test-0000').toString('base64')}`,
      GIT_TERMINAL_PROMPT: '0',
    })
    expect(env.GIT_SSH_COMMAND).toBeUndefined()
    expect(await withAuth(undefined, async (e) => e)).toEqual({})
  })
})
