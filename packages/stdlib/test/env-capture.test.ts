import { CAPTURE_LABEL, playEnvCaptures } from '@mp/screenshots'
import { describe, expect, it } from 'vitest'
import { BUILTIN_SKILLS, STRUCTURE_CHANGE_SKILL, UI_CHANGE_SKILL } from '../src/builtin-skills.ts'
import { CODE_OWN_FILE_WRITES, codeAccess } from '../src/code-mode.ts'
import { DEFAULT_TOOLSET } from '../src/toolsets.ts'
import { stack } from './helpers.ts'

describe('env.capture', () => {
  it("captures the session's app on its environment's network and saves the files under /captures/<date>-<name>/", async () => {
    const t = await stack()
    const played = playEnvCaptures(t.containers)
    const up = await t.out('env.up', { image: 'node:22', expose: [5173] })
    const r = await t.out('env.capture', {
      path: '/settings',
      steps: [{ click: 'Profile' }, { type: { into: 'Name', text: 'Ana' } }, { shot: 'Typed name' }, { press: 'Enter' }],
      name: 'Profile after',
    })
    expect(r.dir).toBe('/captures/2026-09-29-profile-after')
    expect(r.files.map((f: { path: string }) => f.path)).toEqual([
      '/captures/2026-09-29-profile-after/step-03-typed-name.png',
      '/captures/2026-09-29-profile-after/step-04-end.png',
      '/captures/2026-09-29-profile-after/demo.webm',
    ])
    expect(r.files[0]).toMatchObject({ kind: 'screenshot', label: 'typed-name', step: 3, width: 1280, height: 800 })
    expect(r.files[2]).toMatchObject({ kind: 'video', seconds: 4.2 })
    expect(r.url).toBe('http://main:5173/settings')
    expect(r.description).toMatch(/2 screenshots and a 4 s video/)
    expect(r.note).toMatch(/image\.view/)
    expect(r.failed).toBeUndefined()

    // The files are the employee's own; steps.json says what was done.
    const png = await t.files.read(t.employee.id, r.files[0].path)
    expect(png.encoding).toBe('base64')
    const record = JSON.parse((await t.files.read(t.employee.id, r.stepsFile)).content)
    expect(record).toMatchObject({ url: 'http://main:5173/settings', viewport: { width: 1280, height: 800 } })
    expect(record.steps).toHaveLength(4)
    expect(record.results.map((s: { kind: string }) => s.kind)).toEqual(['open', 'click', 'type', 'shot', 'press'])

    // The browser ran next to the environment, on its network, and is gone.
    expect(played[0]!.envId).not.toBe(up.envId)
    // 24 fps unless asked otherwise.
    expect(played[0]!.job).toMatchObject({ fps: 24 })
    const spec = t.containers.created.find((s) => s.labels?.[CAPTURE_LABEL])!
    expect(spec.joinEnv).toBe(up.envId)
    expect(spec.allowInternet).toBeFalsy()
    expect(spec.egress).toBeUndefined()
    expect(spec.env).toBeUndefined()
    expect(t.containers.envs().map((e) => e.info.id)).toEqual([up.envId])

    // A second capture with the same name gets a folder of its own.
    const again = await t.out('env.capture', { port: 5173, name: 'Profile after', video: false })
    expect(again.dir).toBe('/captures/2026-09-29-profile-after-2')
    expect(again.files.map((f: { path: string }) => f.path)).toEqual(['/captures/2026-09-29-profile-after-2/step-00-end.png'])
  })

  it('says which step failed, with a screenshot of that moment', async () => {
    const t = await stack()
    playEnvCaptures(t.containers, { failAt: 1 })
    await t.out('env.up', { image: 'node:22' })
    const r = await t.out('env.capture', { port: 3000, steps: [{ click: 'Delete' }] })
    expect(r.failed).toMatchObject({ index: 1, kind: 'click' })
    expect(r.description).toMatch(/Stopped at step 1 \(click\)/)
    expect(r.files[0].path).toMatch(/step-01-failed-click-1\.png$/)
  })

  it('refuses without an environment, without a port to open, and with bad steps, before starting anything', async () => {
    const t = await stack()
    playEnvCaptures(t.containers)
    expect(JSON.stringify((await t.call('env.capture', { port: 3000 })).output)).toMatch(/no environment/)
    await t.out('env.up', { image: 'node:22', expose: [3000, 4000] })
    const created = t.containers.created.length
    for (const [args, msg] of [
      [{}, /which port/],
      [{ port: 70000 }, /port must be/],
      [{ port: 3000, path: 'https://example.com/' }, /path must be a path/],
      [{ port: 3000, steps: [{ hover: '#x' }] }, /exactly one of/],
      [{ port: 3000, steps: [{ wait: 60_000 }] }, /wait is milliseconds/],
      [{ port: 3000, viewport: { width: 5, height: 5 } }, /viewport/],
      [{ port: 3000, screenshots: 'some' }, /screenshots must be/],
    ] as const) {
      const r = await t.call('env.capture', args)
      expect(r.isError, JSON.stringify(args)).toBe(true)
      expect(JSON.stringify(r.output)).toMatch(msg)
    }
    expect(t.containers.created).toHaveLength(created)
  })

  it('is in the default toolset, and code may call it without allowWrites (it writes only the own files)', async () => {
    const t = await stack()
    expect(DEFAULT_TOOLSET).toContain('env.capture')
    expect(CODE_OWN_FILE_WRITES).toContain('env.capture')
    expect(codeAccess(t.tools.get('env.capture')!.def)).toBe('read')
    const off = await stack({ envCapture: false })
    expect(off.tools.get('env.capture')).toBeNull()
  })
})

describe('the "Showing a UI change" skill', () => {
  it('ships with the harness and says how: capture before and after, check for private data, comment on the MR', () => {
    expect(BUILTIN_SKILLS).toContain(UI_CHANGE_SKILL)
    for (const must of [/env\.capture/, /image\.view/, /comment_with_files/, /private\s+data/, /never\s+merge/])
      expect(UI_CHANGE_SKILL.body).toMatch(must)
    expect(UI_CHANGE_SKILL.whenToUse).toMatch(/demo/)
  })
})

describe('the "Showing a structural change" skill', () => {
  it('ships with the harness and says how: Projections of the merge base against the branch, checked, posted on the MR', () => {
    expect(BUILTIN_SKILLS).toContain(STRUCTURE_CHANGE_SKILL)
    const body = STRUCTURE_CHANGE_SKILL.body
    for (const must of [
      /projections compare origin\/<base>\.\.\.HEAD/,
      /--png \/files\/projections\//,
      /sha256sum --check/,
      /image\.view/,
      /comment_with_files/,
      /never merge/,
    ])
      expect(body).toMatch(must)
    // Repository code never runs: no --trust, and nothing is committed to the repository.
    expect(body).toMatch(/Never pass --trust/)
    // What a test run needed: a browser path, and no sandbox as root inside the environment.
    expect(body).toMatch(/PROJECTIONS_BROWSER_NO_SANDBOX=1/)
    expect(body).toMatch(/never commit it/)
    expect(STRUCTURE_CHANGE_SKILL.whenToUse).toMatch(/schema/)
    // Code spans render as code: the template keeps its backticks.
    expect(body).toContain('`projections list`')
  })
})
