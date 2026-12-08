/**
 * Finds key-shaped values in text people send: API keys, tokens and passwords pasted into a message.
 *
 * Conservative on purpose: a false positive hides part of someone's message, so a value counts only when
 * it has a known provider's shape (`sk-ant-…`, `xoxb-…`, `ghp_…`, `AKIA…`), sits in a private key block,
 * is assigned to a name that says it's secret (`DB_PASSWORD=…`), or is a long random token right after a
 * word like "token" or "api key". Ids (ULIDs, `ses_…`, Slack ids, UUIDs), hashes (git shas, sha256), URLs
 * and base64 blobs (images) never count on their own.
 */

export interface DetectedSecret {
  /** The value exactly as it appears in the text. */
  value: string
  /** Offset of the value in the text. */
  index: number
  /** What it looks like, e.g. `anthropic`, `openai`, `github`, `assignment`, `generic`. */
  kind: string
  /** A secret name suggested from the shape and the words around it, e.g. `OPENAI_API_KEY`. */
  name: string
}

// A token starts and ends at a boundary: never in the middle of a longer word, id or base64 run.
const B = '(?<![A-Za-z0-9_+/-])'
const E = '(?![A-Za-z0-9_+/=-])'

interface Shape {
  kind: string
  re: RegExp
  /** The name it gets when the words around it say nothing more specific. */
  name: string
  /** The provider words around it may name it (a plain `sk-…` key is OpenAI's, DeepSeek's, Kimi's…). */
  contextual?: boolean
}

/** Known providers' key shapes, most specific first. */
const SHAPES: Shape[] = [
  { kind: 'anthropic', re: new RegExp(`${B}sk-ant-[A-Za-z0-9_-]{32,}${E}`, 'g'), name: 'ANTHROPIC_API_KEY' },
  { kind: 'openrouter', re: new RegExp(`${B}sk-or-v1-[a-f0-9]{48,}${E}`, 'g'), name: 'OPENROUTER_API_KEY' },
  {
    kind: 'openai',
    re: new RegExp(`${B}sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}${E}`, 'g'),
    name: 'OPENAI_API_KEY',
  },
  { kind: 'openai', re: new RegExp(`${B}sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}${E}`, 'g'), name: 'OPENAI_API_KEY' },
  // Many providers (DeepSeek, Moonshot, OpenAI's older keys) use a bare `sk-` and a long random tail.
  { kind: 'sk', re: new RegExp(`${B}sk-[A-Za-z0-9_-]{30,}${E}`, 'g'), name: 'API_KEY', contextual: true },
  { kind: 'stripe', re: new RegExp(`${B}(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}${E}`, 'g'), name: 'STRIPE_SECRET_KEY' },
  { kind: 'stripe-webhook', re: new RegExp(`${B}whsec_[A-Za-z0-9]{24,}${E}`, 'g'), name: 'STRIPE_WEBHOOK_SECRET' },
  { kind: 'slack', re: new RegExp(`${B}xoxb-[A-Za-z0-9-]{20,}${E}`, 'g'), name: 'SLACK_BOT_TOKEN' },
  { kind: 'slack', re: new RegExp(`${B}xox[aprs]-[A-Za-z0-9-]{20,}${E}`, 'g'), name: 'SLACK_TOKEN' },
  { kind: 'slack', re: new RegExp(`${B}xapp-[0-9]-[A-Za-z0-9-]{20,}${E}`, 'g'), name: 'SLACK_APP_TOKEN' },
  { kind: 'github', re: new RegExp(`${B}gh[pousr]_[A-Za-z0-9]{36,}${E}`, 'g'), name: 'GITHUB_TOKEN' },
  { kind: 'github', re: new RegExp(`${B}github_pat_[A-Za-z0-9_]{50,}${E}`, 'g'), name: 'GITHUB_TOKEN' },
  { kind: 'gitlab', re: new RegExp(`${B}gl(?:pat|dt|rt|ptt)-[A-Za-z0-9_-]{20,}${E}`, 'g'), name: 'GITLAB_TOKEN' },
  { kind: 'aws', re: new RegExp(`${B}(?:AKIA|ASIA)[0-9A-Z]{16}${E}`, 'g'), name: 'AWS_ACCESS_KEY_ID' },
  { kind: 'google', re: new RegExp(`${B}AIza[0-9A-Za-z_-]{35}${E}`, 'g'), name: 'GOOGLE_API_KEY', contextual: true },
  { kind: 'linear', re: new RegExp(`${B}lin_(?:api|oauth)_[A-Za-z0-9]{32,}${E}`, 'g'), name: 'LINEAR_API_KEY' },
  { kind: 'huggingface', re: new RegExp(`${B}hf_[A-Za-z0-9]{30,}${E}`, 'g'), name: 'HF_TOKEN' },
  { kind: 'groq', re: new RegExp(`${B}gsk_[A-Za-z0-9]{40,}${E}`, 'g'), name: 'GROQ_API_KEY' },
  { kind: 'xai', re: new RegExp(`${B}xai-[A-Za-z0-9]{40,}${E}`, 'g'), name: 'XAI_API_KEY' },
  { kind: 'npm', re: new RegExp(`${B}npm_[A-Za-z0-9]{36}${E}`, 'g'), name: 'NPM_TOKEN' },
  { kind: 'sendgrid', re: new RegExp(`${B}SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{30,}${E}`, 'g'), name: 'SENDGRID_API_KEY' },
]

const PRIVATE_KEY = /-----BEGIN ((?:RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY)-----[\s\S]*?-----END \1-----/g

/** Provider words in the text before a value, and the name a key gets near them. */
const PROVIDERS: [RegExp, string][] = [
  [/\bopen ?ai\b|\bgpt\b|\bchatgpt\b/i, 'OPENAI_API_KEY'],
  [/\banthropic\b|\bclaude\b/i, 'ANTHROPIC_API_KEY'],
  [/\bdeep ?seek\b/i, 'DEEPSEEK_API_KEY'],
  [/\bkimi\b|\bmoonshot\b/i, 'MOONSHOT_API_KEY'],
  [/\bopen ?router\b/i, 'OPENROUTER_API_KEY'],
  [/\bgroq\b/i, 'GROQ_API_KEY'],
  [/\bmistral\b/i, 'MISTRAL_API_KEY'],
  [/\bgemini\b/i, 'GEMINI_API_KEY'],
  [/\bgoogle\b|\bgcp\b/i, 'GOOGLE_API_KEY'],
  [/\btogether\b/i, 'TOGETHER_API_KEY'],
  [/\bfireworks\b/i, 'FIREWORKS_API_KEY'],
  [/\bperplexity\b/i, 'PERPLEXITY_API_KEY'],
  [/\bxai\b|\bgrok\b/i, 'XAI_API_KEY'],
  [/\bcohere\b/i, 'COHERE_API_KEY'],
  [/\breplicate\b/i, 'REPLICATE_API_TOKEN'],
  [/\belevenlabs\b/i, 'ELEVENLABS_API_KEY'],
  [/\bsendgrid\b/i, 'SENDGRID_API_KEY'],
  [/\btwilio\b/i, 'TWILIO_AUTH_TOKEN'],
  [/\bstripe\b/i, 'STRIPE_SECRET_KEY'],
  [/\baws\b|\bamazon\b/i, 'AWS_SECRET_ACCESS_KEY'],
  [/\bgithub\b/i, 'GITHUB_TOKEN'],
  [/\bgitlab\b/i, 'GITLAB_TOKEN'],
  [/\bslack\b/i, 'SLACK_TOKEN'],
  [/\blinear\b/i, 'LINEAR_API_KEY'],
  [/\bnpm\b/i, 'NPM_TOKEN'],
  [/\bsentry\b/i, 'SENTRY_AUTH_TOKEN'],
  [/\bvercel\b/i, 'VERCEL_TOKEN'],
  [/\bcloudflare\b/i, 'CLOUDFLARE_API_TOKEN'],
]

/** The provider named closest before `index` (within the line before and the current one), if any. */
function providerBefore(text: string, index: number): string | undefined {
  const lineStart = text.lastIndexOf('\n', index - 1)
  const prevStart = lineStart > 0 ? text.lastIndexOf('\n', lineStart - 1) : -1
  const before = text.slice(Math.max(prevStart + 1, index - 120), index)
  let best: { at: number; name: string } | undefined
  for (const [re, name] of PROVIDERS) {
    const g = new RegExp(re.source, 'gi')
    for (let m = g.exec(before); m; m = g.exec(before)) if (!best || m.index > best.at) best = { at: m.index, name }
  }
  return best?.name
}

/** `FOO_API_KEY=`, `FOO_TOKEN: `, `export FOO_SECRET="` right before `index`: the name the value was given. */
const ASSIGNED_BEFORE = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)\s*(?:=|:)\s*["'`]?$/
const SECRET_WORD = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?|AUTH|APIKEY|DSN)(?:_|$)/

function assignedName(text: string, index: number): string | undefined {
  const m = ASSIGNED_BEFORE.exec(text.slice(Math.max(0, index - 80), index))
  if (!m) return undefined
  const name = m[1]!
  return SECRET_WORD.test(name) && name.length <= 64 ? name : undefined
}

// ─── Generic tokens ─────────────────────────────────────────────────────────

/** A word right before the value that says it is secret. `key` alone is weaker: hex hashes after it don't count. */
const STRONG_WORD =
  /(?:api[ _-]?key|apikey|access[ _-]?key|secret(?:[ _-]?key)?|token|password|passwd|passphrase|pwd|bearer|credentials?|auth(?:orization)?)/i
// The word, then either a separator (`:`, `=`, `is`, after up to four words: "token for staging:") or just a space ("Bearer …").
const KEYWORD_BEFORE = new RegExp(
  `\\b(${STRONG_WORD.source}|key)\\b(?:(?:[ \\t]+[A-Za-z][\\w'.-]*){0,4}?[ \\t]*(?:[:=]|[ \\t]is|[ \\t]was)[ \\t]*\\n?[ \\t]*|[ \\t]+)["'\`]?$`,
  'i',
)
const CANDIDATE = /(?<![A-Za-z0-9_+/.-])[A-Za-z0-9][A-Za-z0-9_+/.-]{19,255}={0,2}(?![A-Za-z0-9_+/=.-])/g

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/
const PREFIXED_ID = /^[a-z][a-z0-9]*_[0-9A-HJKMNP-TV-Z]{26}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX = /^[0-9a-f]+$/i
const SLACK_ID = /^[UWCDGBTEA][A-Z0-9]{7,12}$/

/** Shannon entropy in bits per character. */
export function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

/** Looks like a random token: mixed classes, digits, high entropy, and not an id, hash, version or path. */
function randomLooking(v: string, strong: boolean): boolean {
  if (ULID.test(v) || PREFIXED_ID.test(v) || UUID.test(v) || SLACK_ID.test(v)) return false
  if (HEX.test(v) && !strong) return false
  if (/^\d+$/.test(v) || /^v?\d+(?:\.\d+)+/.test(v)) return false
  if (/[./]/.test(v) && /\.(?:com|org|net|io|dev|png|jpe?g|gif|svg|ts|js|json|md|txt|html?)$/i.test(v)) return false
  if ((v.match(/\//g) ?? []).length > 1) return false
  const lower = /[a-z]/.test(v)
  const upper = /[A-Z]/.test(v)
  const digits = (v.match(/[0-9]/g) ?? []).length
  if (digits < 2) return false
  if (!HEX.test(v) && !(lower && upper) && !/[_+=-]/.test(v)) return false
  return entropy(v) >= (HEX.test(v) ? 3.0 : 3.5)
}

const PLACEHOLDER_VALUE =
  /^(?:x{3,}|\*{3,}|\.{3,}|<.*>|\$\{?.*\}?|changeme|your[_-].*|example.*|placeholder|redacted|null|none|undefined|true|false)$/i

/** A name for a generic value from the word before it. */
function genericName(word: string, provider: string | undefined): string {
  const w = word.toLowerCase().replace(/[ _-]/g, '')
  if (/^(?:password|passwd|passphrase|pwd)$/.test(w)) return provider ? `${provider.split('_')[0]}_PASSWORD` : 'PASSWORD'
  if (provider) return provider
  if (w === 'token' || w === 'bearer' || w === 'auth' || w === 'authorization') return 'API_TOKEN'
  if (w.startsWith('secret')) return 'SECRET_KEY'
  return 'API_KEY'
}

/** A value that's code, not a secret: `process.env.DB_PASSWORD`, `os.environ[`, `getenv(`. */
const CODE_VALUE = /[()[\]{}]|^(?:process\.env|os\.environ|env\.|secrets\.|vars\.)|^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/

// ─── Detection ──────────────────────────────────────────────────────────────

/** Every key-shaped value in `text`, in order, each value once. */
export function detectSecrets(text: string): DetectedSecret[] {
  if (!text || text.length < 8) return []
  const found: DetectedSecret[] = []
  const taken: [number, number][] = []
  const overlaps = (s: number, e: number) => taken.some(([a, b]) => s < b && a < e)
  const add = (value: string, index: number, kind: string, name: string) => {
    if (overlaps(index, index + value.length)) return
    taken.push([index, index + value.length])
    found.push({ value, index, kind, name })
  }

  for (const m of text.matchAll(PRIVATE_KEY))
    add(m[0], m.index, 'private-key', m[1] === 'OPENSSH PRIVATE KEY' ? 'SSH_PRIVATE_KEY' : 'PRIVATE_KEY')

  let aws = false
  for (const shape of SHAPES) {
    for (const m of text.matchAll(shape.re)) {
      // Inside a data: URI or a base64 run: not a key someone pasted.
      if (/base64,[A-Za-z0-9+/=]*$/.test(text.slice(Math.max(0, m.index - 200), m.index))) continue
      const name = assignedName(text, m.index) ?? (shape.contextual ? providerBefore(text, m.index) : undefined) ?? shape.name
      add(m[0], m.index, shape.kind, name)
      if (shape.kind === 'aws') aws = true
    }
  }

  // Values assigned to a secret-sounding name: `DB_PASSWORD=hunter2hunter2`, `export OPENAI_API_KEY="…"`.
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*)\s*[=:]\s*(["'`]?)([^\s"'`]{8,512})\2/g)) {
    const name = m[1]!
    const value = m[3]!
    if (!SECRET_WORD.test(name) || PLACEHOLDER_VALUE.test(value) || /^\$/.test(value) || CODE_VALUE.test(value)) continue
    if (/^https?:\/\/[^@]*$/.test(value)) continue
    // A password can be any word; other names (`SORT_KEY=createdAt`) need a value that looks generated.
    if (!/PASS|PWD/.test(name) && (value.length < 12 || !/[0-9]/.test(value) || entropy(value) < 3)) continue
    const index = m.index + m[0].length - value.length - m[2]!.length
    add(value, index, 'assignment', name)
  }

  // Long random tokens right after a word that says they're secret.
  for (const m of text.matchAll(CANDIDATE)) {
    const value = m[0].replace(/[.]+$/, '')
    if (value.length < 20) continue
    const before = text.slice(Math.max(0, m.index - 60), m.index)
    // In a URL or a data: URI: never on its own.
    if (/(?:\S*:\/\/\S*|base64,)$/.test(before)) continue
    const kw = KEYWORD_BEFORE.exec(before)
    const awsSecret = aws && value.length === 40 && /^[A-Za-z0-9/+]{40}$/.test(value)
    if (!kw && !awsSecret) continue
    const word = kw?.[1] ?? 'secret'
    const strong = STRONG_WORD.test(word)
    if (!randomLooking(value, strong) && !(awsSecret && entropy(value) >= 3.5)) continue
    const name = awsSecret ? 'AWS_SECRET_ACCESS_KEY' : genericName(word, providerBefore(text, m.index))
    add(value, m.index, awsSecret ? 'aws-secret' : 'generic', name)
  }

  return found.sort((a, b) => a.index - b.index).filter((d, i, all) => all.findIndex((x) => x.value === d.value) === i)
}

// ─── Placeholders ───────────────────────────────────────────────────────────

/** What a captured secret's value is replaced with in the text that's kept. */
export const secretPlaceholder = (name: string) => `[secret: ${name} — saved, use it by name]`

/** Finds the placeholders in a text: the names of the secrets taken out of it. */
export const PLACEHOLDER_RE = /\[secret: ([A-Za-z_][A-Za-z0-9_]{0,127}) — saved, use it by name\]/g

/** Replaces every occurrence of each value, longest first, with what `replacement` gives for it. */
export function replaceValues(text: string, values: Map<string, string>): string {
  if (!values.size || !text) return text
  let out = text
  for (const v of [...values.keys()].sort((a, b) => b.length - a.length))
    if (out.includes(v)) out = out.split(v).join(values.get(v)!)
  return out
}

/** Picks a name not in `taken`: `NAME`, then `NAME_2`, `NAME_3`… */
export function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) return name
  for (let i = 2; ; i++) if (!taken.has(`${name}_${i}`)) return `${name}_${i}`
}
