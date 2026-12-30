import type { SetupStep } from '@mp/api'
import { errorMessage, isMpError, UnavailableError, ValidationError } from '@mp/core'
import { createWhatsAppClient, verifyTokenFor, type WhatsAppClient, whatsappErrorCode } from '@mp/integration-whatsapp'
import {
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

interface NumberInfo {
  display_phone_number?: string
  verified_name?: string
  quality_rating?: string
  webhook_configuration?: { phone_number?: string; whatsapp_business_account?: string; application?: string }
}

const NEEDED = ['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_APP_SECRET'] as const

const clientFor = (ctx: SetupContext): WhatsAppClient =>
  createWhatsAppClient({
    token: ctx.values.WHATSAPP_ACCESS_TOKEN ?? '',
    ...(ctx.deps.baseUrls.whatsapp ? { baseUrl: ctx.deps.baseUrls.whatsapp } : {}),
    fetch: ((url: string, init: RequestInit = {}) =>
      ctx.deps.fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(ctx.deps.timeoutMs) })) as typeof fetch,
    retry: { attempts: 1 },
  })

/** The number as Meta knows it: `ValidationError` when Meta refuses the token or the id. */
async function numberInfo(ctx: SetupContext): Promise<NumberInfo> {
  try {
    return await clientFor(ctx).call<NumberInfo>(ctx.values.WHATSAPP_PHONE_NUMBER_ID!, {
      query: { fields: 'display_phone_number,verified_name,quality_rating,webhook_configuration' },
    })
  } catch (err) {
    const code = whatsappErrorCode(err)
    if (code === 190) throw new ValidationError('Meta rejected the access token.')
    if (code === 100 || code === 10 || code === 200)
      throw new ValidationError(
        'Meta doesn’t give this token that phone number: check the Phone number ID, and that the system user has the WhatsApp account and the whatsapp_business_messaging permission.',
      )
    throw new UnavailableError(redact(ctx, errorMessage(err)))
  }
}

const nameOf = (n: NumberInfo) => [n.verified_name, n.display_phone_number].filter(Boolean).join(', ') || 'the number'

/** Where Meta sends this number's messages now: its own address, else its account's, else the app's. */
const deliversTo = (n: NumberInfo) => {
  const w = n.webhook_configuration
  return w?.phone_number || w?.whatsapp_business_account || w?.application || undefined
}

const webhookProblem = (url: string): string | undefined =>
  !url.startsWith('https://') || /^https:\/\/(localhost|127\.|\[::1\])/.test(url)
    ? 'Meta only delivers to a public https:// address: set PUBLIC_URL to the harness’s.'
    : undefined

/** WhatsApp's guided setup: the business number, its webhook, who may write to it, routing. */
export const whatsappSetup: IntegrationSetupModule = {
  name: 'whatsapp',
  label: 'WhatsApp',
  tokenSecret: 'WHATSAPP_PHONE_NUMBER_ID',
  secrets: [
    { name: 'WHATSAPP_PHONE_NUMBER_ID', label: 'Phone number ID (not the number)', placeholder: '15 or so digits' },
    { name: 'WHATSAPP_ACCESS_TOKEN', label: 'System user access token', placeholder: 'EAA…' },
    { name: 'WHATSAPP_APP_SECRET', label: 'App secret', placeholder: '32 hex characters' },
    {
      name: 'WHATSAPP_BUSINESS_ACCOUNT_ID',
      label: 'WhatsApp Business Account ID (for templates)',
      placeholder: '15 or so digits',
    },
  ],

  async check(ctx) {
    const v = ctx.values
    const missing = NEEDED.filter((n) => !v[n])
    const own = secretState(ctx.metas, 'WHATSAPP_PHONE_NUMBER_ID', ctx.employee.id).own
    const steps: SetupStep[] = []
    const title = 'Connect its business number'
    let info: NumberInfo | null = null
    if (missing.length)
      steps.push(
        step(
          'number',
          title,
          missing.length === NEEDED.length ? 'todo' : 'warning',
          missing.length === NEEDED.length
            ? 'Paste the number’s ID, an access token and the app’s secret from Meta’s dashboard.'
            : `Still missing: ${whatsappSetup.secrets
                .filter((s) => (missing as string[]).includes(s.name))
                .map((s) => s.label)
                .join(', ')}.`,
        ),
      )
    else
      try {
        info = await numberInfo(ctx)
        const low = info.quality_rating === 'RED'
        steps.push(
          step(
            'number',
            title,
            own && !low ? 'done' : 'warning',
            `Connected as ${nameOf(info)}.${own ? '' : ' It uses the deployment-wide number: give this employee its own.'}${low ? ' Meta rates its messages low quality and may limit it.' : ''}`,
            {
              number: info.display_phone_number ?? null,
              name: info.verified_name ?? null,
              templates: !!v.WHATSAPP_BUSINESS_ACCOUNT_ID,
            },
          ),
        )
      } catch (err) {
        steps.push(step('number', title, err instanceof ValidationError ? 'error' : 'warning', redact(ctx, errorMessage(err))))
      }

    const url = webhookUrl(ctx, 'whatsapp')
    const problem = webhookProblem(url)
    const activity = await ctx.deps.activity.get(ctx.employee.id, 'whatsapp')
    const here = !!info && deliversTo(info) === url
    steps.push(
      step(
        'webhook',
        'Receive its messages',
        here ? (activity ? 'done' : 'warning') : problem ? 'warning' : 'todo',
        here
          ? activity
            ? `Connected; the last notification arrived ${ago(activity.lastAt, ctx.s.clock.now())}.`
            : 'Connected, but nothing has arrived yet. Send the number a message; if nothing comes, check that the app is subscribed to “messages” in Meta’s dashboard (WhatsApp → Configuration).'
          : (problem ?? 'Meta doesn’t send this number’s messages here yet.'),
        {
          url,
          ...(v.WHATSAPP_APP_SECRET && v.WHATSAPP_PHONE_NUMBER_ID
            ? { verifyToken: verifyTokenFor(v.WHATSAPP_APP_SECRET, v.WHATSAPP_PHONE_NUMBER_ID) }
            : {}),
        },
      ),
    )

    const open = ctx.employee.data.outsiderDms === true
    steps.push(
      step(
        'people',
        'Decide who may write to it',
        'done',
        open
          ? 'Anyone who has the number: “DMs from outsiders” is on for this employee.'
          : 'Only people you link: add a colleague’s number to their contact (People → handles, system whatsapp), or link them after their first message. Everyone else is ignored, whatever name they use.',
        { open },
      ),
    )
    steps.push(
      await routingStep(ctx, 'whatsapp', 'WhatsApp', 'The recommended trigger sends its messages to the router context.'),
    )
    return steps
  },

  async validate(ctx, given) {
    for (const name of ['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_BUSINESS_ACCOUNT_ID'])
      if (given[name] !== undefined && !/^\d{5,25}$/.test(given[name]!))
        throw new ValidationError(
          name === 'WHATSAPP_PHONE_NUMBER_ID'
            ? 'The Phone number ID is digits only: the ID under the number in Meta’s dashboard, not the number.'
            : 'The WhatsApp Business Account ID is digits only.',
        )
    if (!ctx.values.WHATSAPP_ACCESS_TOKEN || !ctx.values.WHATSAPP_PHONE_NUMBER_ID) return { message: 'Saved.' }
    try {
      return { message: `Connected as ${nameOf(await numberInfo(ctx))}.` }
    } catch (err) {
      if (isMpError(err, 'validation')) throw new ValidationError(`${errorMessage(err)} Nothing was saved.`)
      return { message: redact(ctx, `Saved, but Meta couldn't be reached to check it: ${errorMessage(err)}`) }
    }
  },

  actions: {
    /** Has Meta send this number's messages to the employee's own address; Meta checks the address at once. */
    async 'register-webhook'(ctx) {
      const v = ctx.values
      if (NEEDED.some((n) => !v[n]))
        throw new ValidationError('Paste the number’s ID, the access token and the app’s secret first.')
      const url = webhookUrl(ctx, 'whatsapp')
      const problem = webhookProblem(url)
      if (problem) throw new ValidationError(problem)
      const client = clientFor(ctx)
      const verify_token = verifyTokenFor(v.WHATSAPP_APP_SECRET!, v.WHATSAPP_PHONE_NUMBER_ID!)
      try {
        // The app must follow the account for any of its numbers' messages to come.
        if (v.WHATSAPP_BUSINESS_ACCOUNT_ID)
          await client.call(`${v.WHATSAPP_BUSINESS_ACCOUNT_ID}/subscribed_apps`, { method: 'POST' })
        await client.call(v.WHATSAPP_PHONE_NUMBER_ID!, {
          method: 'POST',
          body: { webhook_configuration: { override_callback_uri: url, verify_token } },
        })
      } catch (err) {
        throw new UnavailableError(redact(ctx, `Meta didn’t take the address: ${errorMessage(err)}`))
      }
      return `Meta now sends this number’s messages to ${url}.`
    },

    async 'add-trigger'(ctx) {
      return addTrigger(ctx, 'whatsapp', {
        name: 'WhatsApp: messages',
        match: { source: 'integration:whatsapp', filter: { type: 'message.direct' } },
        target: { type: 'router' },
        fork: false,
        mode: 'ephemeral',
      })
    },
  },

  available(steps, ctx) {
    const open = (id: string) => steps.find((s) => s.id === id)?.status !== 'done'
    const ready = NEEDED.every((n) => !!ctx.values[n])
    return [...(ready && open('webhook') ? ['register-webhook'] : []), ...(open('routing') ? ['add-trigger'] : [])]
  },
}
