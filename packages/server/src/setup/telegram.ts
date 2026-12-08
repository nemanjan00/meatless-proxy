import { randomBytes } from 'node:crypto'
import type { SetupStep } from '@mp/api'
import { errorMessage, isMpError, UnavailableError, ValidationError } from '@mp/core'
import {
  ALLOWED_UPDATES,
  createTelegramClient,
  SECRET_TOKEN_RE,
  type TelegramClient,
  telegramErrorCode,
} from '@mp/integration-telegram'
import {
  addHandle,
  addTrigger,
  ago,
  type IntegrationSetupModule,
  redact,
  routingStep,
  type SetupContext,
  secretState,
  step,
  webhookUrl,
} from './common.ts'

interface BotInfo {
  id: number
  username?: string
  first_name?: string
  can_join_groups?: boolean
  can_read_all_group_messages?: boolean
}

interface WebhookInfo {
  url?: string
  pending_update_count?: number
  last_error_date?: number
  last_error_message?: string
  allowed_updates?: string[]
}

/** A Bot API client for one check, with the setup's fetch and timeout, no retries. */
const clientFor = (ctx: SetupContext, token: string): TelegramClient =>
  createTelegramClient({
    token,
    ...(ctx.deps.baseUrls.telegram ? { baseUrl: ctx.deps.baseUrls.telegram } : {}),
    fetch: ((url: string, init: RequestInit = {}) =>
      ctx.deps.fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(ctx.deps.timeoutMs) })) as typeof fetch,
    retry: { attempts: 1 },
  })

/** getMe: `ValidationError` for a token Telegram refuses, `UnavailableError` when it can't be asked. */
async function getMe(ctx: SetupContext, token: string): Promise<BotInfo> {
  try {
    return await clientFor(ctx, token).call<BotInfo>('getMe')
  } catch (err) {
    const code = telegramErrorCode(err)
    if (code === 401 || code === 404) throw new ValidationError('Telegram rejected the bot token.')
    if (isMpError(err, 'unavailable')) throw new UnavailableError(redact(ctx, errorMessage(err)))
    throw new UnavailableError(redact(ctx, `Telegram answered: ${errorMessage(err)}`))
  }
}

const botName = (b: BotInfo) => (b.username ? `@${b.username}` : (b.first_name ?? String(b.id)))

/** Telegram delivers webhooks only over HTTPS, on ports 443, 80, 88 or 8443. */
const webhookProblem = (url: string): string | undefined => {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:')
      return 'Telegram only delivers to an https:// URL: set PUBLIC_URL to the harness’s https address.'
    if (u.port && !['443', '80', '88', '8443'].includes(u.port))
      return `Telegram only delivers to ports 443, 80, 88 and 8443, not ${u.port}.`
    if (/^(localhost|127\.|\[::1\])/.test(u.hostname))
      return 'Telegram can’t reach localhost: set PUBLIC_URL to a public address.'
  } catch {
    return 'The webhook URL isn’t a URL: check PUBLIC_URL.'
  }
  return undefined
}

/** Telegram's guided setup: the bot from BotFather, its webhook, what it reads in groups, routing. */
export const telegramSetup: IntegrationSetupModule = {
  name: 'telegram',
  label: 'Telegram',
  tokenSecret: 'TELEGRAM_BOT_TOKEN',
  secrets: [
    { name: 'TELEGRAM_BOT_TOKEN', label: 'Bot token', placeholder: '123456789:AA…' },
    { name: 'TELEGRAM_WEBHOOK_SECRET', label: 'Webhook secret token (optional: “Register webhook” makes one)' },
  ],

  async check(ctx) {
    const id = ctx.employee.id
    const token = ctx.values.TELEGRAM_BOT_TOKEN
    const tokenState = secretState(ctx.metas, 'TELEGRAM_BOT_TOKEN', id)
    const secret = secretState(ctx.metas, 'TELEGRAM_WEBHOOK_SECRET', id)
    const url = webhookUrl(ctx, 'telegram')
    const steps: SetupStep[] = []
    let bot: BotInfo | null = null

    // (a) The bot, from BotFather, checked with getMe.
    if (!token)
      steps.push(
        step('bot', 'Create the bot and paste its token', 'todo', 'Create a bot with @BotFather and paste the token it gives.'),
      )
    else {
      try {
        bot = await getMe(ctx, token)
        steps.push(
          step(
            'bot',
            'Create the bot and paste its token',
            tokenState.own ? 'done' : 'warning',
            `Connected as ${botName(bot)}.${tokenState.own ? '' : ' It uses the deployment-wide bot: paste this employee’s own token to give it its own bot.'}`,
            { botId: bot.id, username: bot.username ?? null },
          ),
        )
      } catch (err) {
        steps.push(
          step(
            'bot',
            'Create the bot and paste its token',
            err instanceof ValidationError ? 'error' : 'warning',
            redact(ctx, errorMessage(err)),
          ),
        )
      }
    }

    // (b) The webhook: where Telegram sends updates, with the secret token.
    const problem = webhookProblem(url)
    const activity = await ctx.deps.activity.get(id, 'telegram')
    let info: WebhookInfo | null = null
    if (bot && token)
      info = await clientFor(ctx, token)
        .call<WebhookInfo>('getWebhookInfo')
        .catch(() => null)
    const registered = info?.url === url
    const lastError = info?.last_error_message
      ? ` Telegram’s last delivery error${info.last_error_date ? ` (${ago(new Date(info.last_error_date * 1000).toISOString(), ctx.s.clock.now())})` : ''}: ${info.last_error_message}.`
      : ''
    const data = { url, secretSet: secret.own, allowedUpdates: ALLOWED_UPDATES }
    if (registered && secret.own && activity)
      steps.push(
        step(
          'webhook',
          'Register the webhook',
          lastError && (info?.last_error_date ?? 0) * 1000 > Date.parse(activity.lastAt) ? 'warning' : 'done',
          `Registered; the last update arrived ${ago(activity.lastAt, ctx.s.clock.now())}.${lastError}`,
          data,
        ),
      )
    else if (registered && secret.own)
      steps.push(
        step(
          'webhook',
          'Register the webhook',
          lastError ? 'warning' : 'done',
          `Registered at ${url}; no update has arrived yet. Send the bot a message to see one.${lastError}`,
          data,
        ),
      )
    else
      steps.push(
        step(
          'webhook',
          'Register the webhook',
          problem ? 'warning' : 'todo',
          problem ??
            (info?.url
              ? `The bot’s webhook points elsewhere (${info.url}): register it here to send its updates to the harness.`
              : 'Register the webhook: the harness sets it with a secret token it generates.'),
          data,
        ),
      )

    // (c) Groups: with privacy mode on, a bot sees only messages meant for it.
    if (bot)
      steps.push(
        step(
          'groups',
          'Add it to groups',
          bot.can_read_all_group_messages ? 'done' : 'todo',
          bot.can_read_all_group_messages
            ? 'Privacy mode is off: in groups it reads every message, and answers when mentioned or replied to.'
            : 'Privacy mode is on: in groups it sees only mentions of it, replies to it and commands. That’s enough to answer when asked; turn it off with BotFather’s /setprivacy for read_messages to see whole conversations.',
          { optional: true, canJoinGroups: bot.can_join_groups !== false, readsAll: !!bot.can_read_all_group_messages },
        ),
      )

    steps.push(
      await routingStep(ctx, 'telegram', 'Telegram', 'The recommended trigger sends its mentions and DMs to the router context.'),
    )
    return steps
  },

  async validate(ctx, given) {
    if (given.TELEGRAM_WEBHOOK_SECRET !== undefined && !SECRET_TOKEN_RE.test(given.TELEGRAM_WEBHOOK_SECRET))
      throw new ValidationError('The webhook secret token is 1-256 characters of letters, digits, _ and -.')
    if (given.TELEGRAM_BOT_TOKEN === undefined) return { message: 'Webhook secret saved. Register the webhook again to use it.' }
    let bot: BotInfo
    try {
      bot = await getMe(ctx, given.TELEGRAM_BOT_TOKEN)
    } catch (err) {
      if (err instanceof ValidationError) throw new ValidationError('Telegram rejected the bot token. It was not saved.')
      return { message: redact(ctx, `Saved, but Telegram couldn't be reached to check it: ${errorMessage(err)}`) }
    }
    return { message: `Connected as ${botName(bot)}.`, after: () => addHandle(ctx, 'telegram', String(bot.id)) }
  },

  actions: {
    /** Points the bot's webhook at the harness with a fresh secret token (setWebhook), and stores the secret. */
    async 'register-webhook'(ctx) {
      const token = ctx.values.TELEGRAM_BOT_TOKEN
      if (!token) throw new ValidationError('Paste the bot token first.')
      const url = webhookUrl(ctx, 'telegram')
      const problem = webhookProblem(url)
      if (problem) throw new ValidationError(problem)
      const own = secretState(ctx.metas, 'TELEGRAM_WEBHOOK_SECRET', ctx.employee.id).own
      const secret =
        own && ctx.values.TELEGRAM_WEBHOOK_SECRET ? ctx.values.TELEGRAM_WEBHOOK_SECRET : randomBytes(32).toString('base64url')
      // Stored first: an update Telegram sends right after setWebhook must verify.
      if (!own)
        await ctx.s.secrets.set('TELEGRAM_WEBHOOK_SECRET', secret, { type: 'employee', id: ctx.employee.id }, ctx.actor.id)
      try {
        await clientFor(ctx, token).call(
          'setWebhook',
          { url, secret_token: secret, allowed_updates: ALLOWED_UPDATES, max_connections: 10 },
          { write: true },
        )
      } catch (err) {
        throw new UnavailableError(
          redact({ values: { ...ctx.values, secret } }, `Telegram didn’t set the webhook: ${errorMessage(err)}`),
        )
      }
      return `Registered the webhook at ${url}${own ? '' : ' with a new secret token, saved for this employee'}.`
    },

    async 'add-trigger'(ctx) {
      return addTrigger(ctx, 'telegram', {
        name: 'Telegram: mentions and DMs',
        match: { source: 'integration:telegram', filter: { type: { $in: ['message.mentioned', 'message.direct'] } } },
        target: { type: 'router' },
        fork: false,
        mode: 'ephemeral',
      })
    },
  },

  available(steps, ctx) {
    const out: string[] = []
    const status = (id: string) => steps.find((s) => s.id === id)?.status
    const botOk = status('bot') === 'done' || status('bot') === 'warning'
    if (botOk && ctx.values.TELEGRAM_BOT_TOKEN && status('webhook') !== 'done') out.push('register-webhook')
    if (status('routing') !== 'done') out.push('add-trigger')
    return out
  },
}
