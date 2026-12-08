import { newId } from '@mp/core'
import { describe, expect, it } from 'vitest'
import { detectSecrets, entropy, replaceValues, secretPlaceholder, uniqueName } from '../src/index.ts'
import { fakeChars, fakeKey } from '../src/fake.ts'

const HEX = '0123456789abcdef'
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
const names = (text: string) => detectSecrets(text).map((d) => d.name)
const values = (text: string) => detectSecrets(text).map((d) => d.value)

describe('detectSecrets: provider shapes', () => {
  const cases: [string, string, string][] = [
    ['anthropic', fakeKey('sk-ant-api03-', 90, 1), 'ANTHROPIC_API_KEY'],
    ['openai project', fakeKey('sk-proj-', 120, 2), 'OPENAI_API_KEY'],
    ['openai service account', fakeKey('sk-svcacct-', 64, 3), 'OPENAI_API_KEY'],
    ['openrouter', fakeKey('sk-or-v1-', 64, 4, HEX), 'OPENROUTER_API_KEY'],
    [
      'slack bot',
      `xoxb-${fakeChars(12, 5, '0123456789')}-${fakeChars(13, 6, '0123456789')}-${fakeChars(24, 7)}`,
      'SLACK_BOT_TOKEN',
    ],
    ['slack user', `xoxp-${fakeChars(12, 8, '0123456789')}-${fakeChars(24, 9)}`, 'SLACK_TOKEN'],
    ['github classic', fakeKey('ghp_', 36, 10), 'GITHUB_TOKEN'],
    ['github oauth', fakeKey('gho_', 36, 11), 'GITHUB_TOKEN'],
    ['github fine-grained', fakeKey('github_pat_', 82, 12), 'GITHUB_TOKEN'],
    ['gitlab', fakeKey('glpat-', 20, 13), 'GITLAB_TOKEN'],
    ['aws access key id', fakeKey('AKIA', 16, 14, UPPER), 'AWS_ACCESS_KEY_ID'],
    ['google', fakeKey('AIza', 35, 15), 'GOOGLE_API_KEY'],
    ['stripe live', fakeKey('sk_live_', 32, 16), 'STRIPE_SECRET_KEY'],
    ['stripe restricted', fakeKey('rk_live_', 32, 17), 'STRIPE_SECRET_KEY'],
    ['linear', fakeKey('lin_api_', 40, 18), 'LINEAR_API_KEY'],
    ['huggingface', fakeKey('hf_', 34, 19), 'HF_TOKEN'],
  ]
  for (const [what, key, name] of cases)
    it(`finds a ${what} key`, () => {
      const found = detectSecrets(`here you go: ${key} thanks`)
      expect(found).toEqual([{ value: key, index: 13, kind: expect.any(String), name }])
    })

  it('finds keys in backticks, quotes, code blocks and at the edges', () => {
    const key = fakeKey('sk-ant-api03-', 90, 21)
    for (const text of [key, `\`${key}\``, `"${key}"`, `\`\`\`\n${key}\n\`\`\``, `(${key})`, `<${key}>`, `${key}.`])
      expect(values(text)).toEqual([key])
  })

  it('names a bare sk- key after the provider it was given for', () => {
    const key = fakeKey('sk-', 48, 22)
    expect(names(`DeepSeek: ${key}`)).toEqual(['DEEPSEEK_API_KEY'])
    expect(names(`kimi key\n${key}`)).toEqual(['MOONSHOT_API_KEY'])
    expect(names(`openai ${key}`)).toEqual(['OPENAI_API_KEY'])
    expect(names(`use this ${key}`)).toEqual(['API_KEY'])
  })

  it('takes the name a value is assigned to', () => {
    const key = fakeKey('sk-proj-', 64, 23)
    expect(names(`export MY_OPENAI_KEY=${key}`)).toEqual(['MY_OPENAI_KEY'])
    expect(names(`ANTHROPIC_API_KEY="${key}"`)).toEqual(['ANTHROPIC_API_KEY'])
  })

  it('finds several keys in one message, in order, each once', () => {
    const a = fakeKey('sk-proj-', 64, 24)
    const b = fakeKey('sk-ant-api03-', 90, 25)
    const c = fakeKey('sk-', 32, 26, HEX)
    const text = `Here are the keys:\nOpenAI: ${a}\nAnthropic: ${b}\nDeepSeek: ${c}\nagain OpenAI ${a}`
    expect(detectSecrets(text).map((d) => [d.name, d.value])).toEqual([
      ['OPENAI_API_KEY', a],
      ['ANTHROPIC_API_KEY', b],
      ['DEEPSEEK_API_KEY', c],
    ])
  })

  it('finds an AWS secret access key next to its key id', () => {
    const id = fakeKey('AKIA', 16, 27, UPPER)
    const secret = fakeChars(40, 28, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789/+')
    expect(detectSecrets(`${id}\n${secret}`).map((d) => d.name)).toEqual(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'])
  })

  it('finds a private key block', () => {
    // Built in pieces: the repo's own leak scan flags a private key header as written.
    const label = ['OPENSSH', 'PRIVATE', 'KEY'].join(' ')
    const block = `-----BEGIN ${label}-----\n${fakeChars(70, 29)}\n${fakeChars(70, 30)}\n-----END ${label}-----`
    expect(detectSecrets(`my key:\n${block}\nthanks`)).toEqual([
      { value: block, index: 8, kind: 'private-key', name: 'SSH_PRIVATE_KEY' },
    ])
  })
})

describe('detectSecrets: generic values', () => {
  it('finds long random tokens right after a word that says they are secret', () => {
    const t = fakeChars(32, 31)
    expect(names(`the token is ${t}`)).toEqual(['API_TOKEN'])
    expect(names(`api key: ${t}`)).toEqual(['API_KEY'])
    expect(names(`Authorization: Bearer ${t}`)).toEqual(['API_TOKEN'])
    expect(names(`password for staging: ${t}`)).toEqual(['PASSWORD'])
    expect(names(`the mistral api key = ${t}`)).toEqual(['MISTRAL_API_KEY'])
    expect(names(`secret:\n${t}`)).toEqual(['SECRET_KEY'])
  })

  it('finds a hex token only after a strong word', () => {
    const hex = fakeChars(32, 32, HEX)
    expect(values(`token: ${hex}`)).toEqual([hex])
    expect(values(`cache key: ${hex}`)).toEqual([])
  })

  it('finds passwords assigned to secret names, even short and plain ones', () => {
    expect(detectSecrets('DB_PASSWORD=hunter2hunter2')).toEqual([
      { value: 'hunter2hunter2', index: 12, kind: 'assignment', name: 'DB_PASSWORD' },
    ])
    expect(values(`STAGING_API_TOKEN: "${fakeChars(24, 33)}"`)).toHaveLength(1)
  })
})

describe('detectSecrets: no false positives', () => {
  const quiet = (text: string) => expect(detectSecrets(text)).toEqual([])

  it('ignores harness ids and ULIDs, even after "token" or "key"', () => {
    const ses = newId('ses')
    quiet(`session ${ses} token: ${ses}`)
    quiet(`key: ${ses.slice(4)}`)
    quiet(`event id ${newId('evt')}, run ${newId('run')}, key ${newId('msg')}`)
  })

  it('ignores Slack ids, timestamps and mentions', () => {
    quiet('<@U0TEST0001> in <#C0TEST0001|general> at 1712345678.123456, token U0TEST0001 key C0TEST00001')
    quiet('channel D0TEST0001, team T0TEST0001, workspace E0TEST0001')
  })

  it('ignores git shas, sha256 hashes and UUIDs', () => {
    const sha = fakeChars(40, 40, HEX)
    const sha256 = fakeChars(64, 41, HEX)
    quiet(`merged ${sha} (sha256 ${sha256}), commit key: ${sha}`)
    quiet('request 6f1c2b8e-4a3d-4f5e-9b2a-1c3d4e5f6a7b, token 6f1c2b8e-4a3d-4f5e-9b2a-1c3d4e5f6a7b')
    quiet(`cache key ${sha256}`)
  })

  it('ignores URLs, paths and file names', () => {
    quiet(`see https://docs.example.com/d/${fakeChars(44, 42)}/edit?usp=sharing and the token docs`)
    quiet('token at /home/ana/projects/vegan/packages/secrets/src/detect.ts')
    quiet(`token https://example.com/download/${fakeChars(30, 43)}`)
    quiet('api key docs: https://platform.example.com/account/api-keys')
  })

  it('ignores base64 images and data URIs', () => {
    const b64 = fakeChars(4000, 44, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/')
    quiet(`data:image/png;base64,${b64}==`)
    quiet(`token: data:image/png;base64,${b64}`)
    quiet(`![img](data:image/png;base64,AKIA${fakeChars(16, 45, UPPER)}${b64})`)
  })

  it('ignores ordinary prose, code and config that names secrets without values', () => {
    quiet('lunch anyone? the key point is that the token budget was exceeded again')
    quiet('const PASSWORD = process.env.DB_PASSWORD')
    quiet('API_KEY=${API_KEY}\nOPENAI_API_KEY=<your-key>\nSTRIPE_KEY=xxxxxxxxxxxx\nSORT_KEY=createdAtTimestamp')
    quiet('npm i @anthropic-ai/sdk && export ANTHROPIC_API_KEY=$ANTHROPIC_API_KEY')
    quiet('the token count is 128000 and the password policy needs 12 characters')
    quiet('version 1.24.3-beta.2+build.20261208 has a new api key page')
    quiet('sk-learn is a library; task-tracker-for-the-team-2026 is a channel')
  })

  it('ignores short strings and empty input', () => {
    quiet('')
    quiet('sk-')
    quiet('token: abc')
  })
})

describe('helpers', () => {
  it('measures entropy', () => {
    expect(entropy('aaaa')).toBe(0)
    expect(entropy(fakeChars(64, 50))).toBeGreaterThan(5)
  })

  it('replaces every occurrence, longest first', () => {
    const map = new Map([
      ['abcdefgh', secretPlaceholder('A')],
      ['abcdefghij', secretPlaceholder('B')],
    ])
    expect(replaceValues('x abcdefghij y abcdefgh', map)).toBe(`x ${secretPlaceholder('B')} y ${secretPlaceholder('A')}`)
  })

  it('picks unique names', () => {
    expect(uniqueName('KEY', new Set())).toBe('KEY')
    expect(uniqueName('KEY', new Set(['KEY', 'KEY_2']))).toBe('KEY_3')
  })
})
