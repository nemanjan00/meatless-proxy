import type { ArtifactCapabilities, ArtifactFormField } from '@mp/api'
import { ValidationError } from '@mp/core'
import { normalizeFields } from '../capabilities.ts'
import { renderMarkdown } from './markdown.ts'
import { header, shell } from './page.ts'
import { escapeHtml } from './text.ts'
import { type PreparedTemplate, type RenderContext, specOf, type TemplateInput } from './types.ts'

/**
 * The `form` type: fields people fill in; each answer is a document of the artifact's `submissions` collection,
 * checked against the fields on the server, attributed to whoever sent it, and (by default) waking the employee.
 * `once` (default): one answer per person, which they can change.
 */

export const FORM_COLLECTION = 'submissions'

export interface FormSpec {
  title?: string
  intro?: string
  fields: ArtifactFormField[]
  submitLabel?: string
  thanks?: string
  once: boolean
  public?: boolean
  notify: boolean
}

export function normalizeForm(raw: Record<string, unknown>): FormSpec {
  const spec: FormSpec = {
    fields: normalizeFields(raw.fields, 'fields'),
    once: raw.once !== false,
    notify: raw.notify !== false,
  }
  if (raw.title !== undefined) spec.title = String(raw.title).slice(0, 200)
  if (raw.intro !== undefined) spec.intro = String(raw.intro).slice(0, 20_000)
  if (raw.submitLabel !== undefined) spec.submitLabel = String(raw.submitLabel).slice(0, 60)
  if (raw.thanks !== undefined) spec.thanks = String(raw.thanks).slice(0, 300)
  if (raw.public === true) spec.public = true
  return spec
}

/** What a form needs at run time: its submissions collection (checked, one per person, private to each) and who's viewing. */
export function formCapabilities(spec: FormSpec): ArtifactCapabilities {
  return {
    db: {
      collections: {
        [FORM_COLLECTION]: {
          schema: spec.fields,
          ...(spec.once ? { perViewer: true } : {}),
          visibility: 'own',
          ...(spec.public ? { public: true } : {}),
          notify: spec.notify,
        },
      },
    },
    viewer: {},
  }
}

export function prepareForm(input: TemplateInput): PreparedTemplate {
  const raw = specOf(input.content, 'a form’s content', ValidationError)
  const spec = normalizeForm({ ...input.options, ...raw })
  return {
    kind: 'form',
    entry: 'form.json',
    files: [{ path: 'form.json', bytes: new TextEncoder().encode(JSON.stringify(spec, null, 2)) }],
    capabilities: formCapabilities(spec),
  }
}

const STAR =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8L3.6 9.7l5.8-.8z"/></svg>'

function fieldHtml(f: ArtifactFormField): string {
  const id = `f-${f.name}`
  const label = escapeHtml(f.label ?? f.name)
  const req = f.required ? '<span class="kit-req" aria-hidden="true">*</span>' : ''
  const help = f.help ? `<span class="kit-help" id="${id}-help">${escapeHtml(f.help)}</span>` : ''
  const described = f.help ? ` aria-describedby="${id}-help"` : ''
  const ph = f.placeholder ? ` placeholder="${escapeHtml(f.placeholder)}"` : ''
  const required = f.required ? ' required aria-required="true"' : ''
  const err = '<span class="kit-error" aria-live="polite"></span>'
  const wrap = (inner: string, asGroup = false) =>
    asGroup
      ? `<fieldset class="kit-field" data-kit-field="${escapeHtml(f.name)}"><legend class="kit-label">${label}${req}</legend>${help}${inner}${err}</fieldset>`
      : `<div class="kit-field" data-kit-field="${escapeHtml(f.name)}"><label class="kit-label" for="${id}">${label}${req}</label>${help}${inner}${err}</div>`
  switch (f.type) {
    case 'textarea':
      return wrap(
        `<textarea class="kit-textarea" id="${id}" name="${escapeHtml(f.name)}"${ph}${required}${described}${f.max ? ` maxlength="${f.max}"` : ''}></textarea>`,
      )
    case 'select':
      return wrap(
        `<select class="kit-select kit-input" id="${id}" name="${escapeHtml(f.name)}"${required}${described}><option value="">Choose…</option>${(f.options ?? []).map((o) => `<option>${escapeHtml(o)}</option>`).join('')}</select>`,
      )
    case 'multiselect':
      return wrap(
        `<div class="kit-chips">${(f.options ?? [])
          .map(
            (o) =>
              `<label class="kit-chip"><input type="checkbox" name="${escapeHtml(f.name)}" value="${escapeHtml(o)}"><span>${escapeHtml(o)}</span></label>`,
          )
          .join('')}</div>`,
        true,
      )
    case 'checkbox':
      return `<div class="kit-field" data-kit-field="${escapeHtml(f.name)}"><label class="kit-check"><input type="checkbox" id="${id}" name="${escapeHtml(f.name)}"${required}${described}><span>${label}${req}</span></label>${help}${err}</div>`
    case 'rating': {
      const max = Math.min(10, Math.max(2, f.max ?? 5))
      const min = Math.max(0, Math.min(max - 1, f.min ?? 1))
      const buttons = Array.from({ length: max - min + 1 }, (_, i) => min + i)
        .map(
          (n) =>
            `<button type="button" data-value="${n}" aria-pressed="false" aria-label="${n} of ${max}">${max <= 5 ? STAR : n}</button>`,
        )
        .join('')
      return wrap(
        `<input type="hidden" name="${escapeHtml(f.name)}" value=""><div class="kit-rating" role="group" data-kit-rating="${escapeHtml(f.name)}">${buttons}</div>`,
        true,
      )
    }
    default: {
      const type = f.type === 'text' ? 'text' : f.type
      const range =
        f.type === 'number'
          ? `${f.min !== undefined ? ` min="${f.min}"` : ''}${f.max !== undefined ? ` max="${f.max}"` : ''} step="any" inputmode="decimal"`
          : f.max !== undefined
            ? ` maxlength="${f.max}"`
            : ''
      return wrap(
        `<input class="kit-input" id="${id}" type="${type}" name="${escapeHtml(f.name)}"${ph}${required}${described}${range}${f.type === 'email' ? ' autocomplete="email"' : ''}>`,
      )
    }
  }
}

/** The form page: the fields (disabled until the runtime answers), and a note when it can't be answered here. */
export function renderForm(json: string, ctx: RenderContext): string {
  const spec = JSON.parse(json) as FormSpec
  const title = ctx.title || spec.title || 'Form'
  const intro = spec.intro
    ? `<div class="kit-prose kit-form-intro">${renderMarkdown(spec.intro, { anchors: false }).html}</div>`
    : ''
  const required = spec.fields.some((f) => f.required)
  const body = `<main class="kit-page kit-narrow">
${header({ title, lede: ctx.description })}
${intro}
<div class="kit-notice kit-form-notice" data-kit-form-notice hidden>Open this form from vegan (or your personal link) to answer.</div>
<div class="kit-form-card">
<form class="kit-form" novalidate>
${spec.fields.map(fieldHtml).join('\n')}
<div class="kit-form-foot"><button class="kit-btn kit-primary" type="submit">${escapeHtml(spec.submitLabel ?? 'Send')}</button><span class="kit-status" data-kit-form-status aria-live="polite"></span><span class="kit-spacer"></span>${required ? '<span class="kit-status"><span class="kit-req">*</span> required</span>' : ''}</div>
</form>
</div>
</main>`
  return shell({
    title,
    kitBase: ctx.kitBase,
    kind: 'form',
    body,
    data: { fields: spec.fields, once: spec.once, ...(spec.thanks ? { thanks: spec.thanks } : {}) },
    capabilities: ctx.capabilities,
    description: ctx.description,
  })
}
