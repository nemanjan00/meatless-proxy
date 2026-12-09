import { ManualClock } from '@mp/core'
import { memoryStorage } from '@mp/files'
import { createRecords } from '@mp/records'
import { memoryStore } from '@mp/store'
import { describe, expect, it } from 'vitest'
import { FAKE_WEBP, THUMBNAIL_CAPTURE_VERSION, THUMBNAILS_OWNER, type Shot, createThumbnails } from '../src/index.ts'

const art = { kind: 'artifact' as const, id: 'art_01TEST' }
const shot = (n = 0): Shot => {
  const bytes = new Uint8Array([...FAKE_WEBP, n])
  return { bytes, mime: 'image/webp', width: 640, height: 400 }
}

function setup() {
  const clock = new ManualClock()
  const storage = memoryStorage()
  const records = createRecords({ store: memoryStore() })
  return { clock, storage, records, t: createThumbnails({ records, storage, clock, claimStaleMs: 60_000 }) }
}

describe('thumbnails', () => {
  it('claims each version once: done or failed versions, and older ones, are never captured again', async () => {
    const { t } = setup()
    expect(await t.claim(art, 1, { by: 'i1' })).toBe(true)
    // Another instance (or a retry) while the first runs.
    expect(await t.claim(art, 1, { by: 'i2' })).toBe(false)
    await t.save(art, 1, shot())
    expect(await t.claim(art, 1, { by: 'i1' })).toBe(false)
    expect(await t.claim(art, 2, { by: 'i1' })).toBe(true)
    await t.fail(art, 2, 'timed out')
    expect(await t.claim(art, 2, { by: 'i1' })).toBe(false)
    expect(await t.claim(art, 1, { by: 'i1' })).toBe(false)
    expect((await t.get(art))!.data).toMatchObject({ version: 2, status: 'failed', error: 'timed out', image: { version: 1 } })
  })

  it('tries a failed version again only after a while', async () => {
    const { t, clock } = setup()
    expect(await t.claim(art, 1, { by: 'i' })).toBe(true)
    await t.fail(art, 1, 'image not pulled yet')
    clock.advance(5 * 3600_000)
    expect(await t.claim(art, 1, { by: 'i' })).toBe(false)
    clock.advance(3600_000)
    expect(await t.claim(art, 1, { by: 'i' })).toBe(true)
    expect((await t.get(art))!.data.error).toBeUndefined()
  })

  it('takes a picture made by an older capture again, once', async () => {
    const { t, records } = setup()
    expect(await t.claim(art, 1, { by: 'i' })).toBe(true)
    await t.save(art, 1, shot())
    expect((await t.get(art))!.data.capture).toBe(THUMBNAIL_CAPTURE_VERSION)
    // As one taken before capture versions existed (or by an older one).
    const cur = (await t.get(art))!
    const { capture: _c, ...old } = cur.data
    await records.update('thumbnail', cur.id, old, { replace: true })
    expect(await t.claim(art, 1, { by: 'i', onlyIfMissing: true })).toBe(true)
    await t.save(art, 1, shot())
    expect(await t.claim(art, 1, { by: 'i' })).toBe(false)
    expect(await t.claim(art, 1, { by: 'i', onlyIfMissing: true })).toBe(false)
  })

  it('takes over a stale claim (its instance died)', async () => {
    const { t, clock } = setup()
    expect(await t.claim(art, 1, { by: 'i1' })).toBe(true)
    clock.advance(30_000)
    expect(await t.claim(art, 1, { by: 'i2' })).toBe(false)
    clock.advance(31_000)
    expect(await t.claim(art, 1, { by: 'i2' })).toBe(true)
    expect((await t.get(art))!.data.claimedBy).toBe('i2')
  })

  it('claims only when missing for a woken app', async () => {
    const { t } = setup()
    const app = { kind: 'app' as const, id: 'app_01TEST' }
    expect(await t.claim(app, 3, { by: 'i', onlyIfMissing: true })).toBe(true)
    await t.save(app, 3, shot())
    expect(await t.claim(app, 4, { by: 'i', onlyIfMissing: true })).toBe(false)
    expect(await t.claim(app, 4, { by: 'i' })).toBe(true)
  })

  it('keeps the last good image while a newer version fails, and the newest when captures finish out of order', async () => {
    const { t, storage } = setup()
    await t.claim(art, 1, { by: 'i' })
    await t.save(art, 1, shot(1))
    await t.claim(art, 2, { by: 'i' })
    await t.fail(art, 2, 'boom')
    let got = await t.read(art)
    expect(got!.image.version).toBe(1)
    expect(got!.bytes.at(-1)).toBe(1)

    // v4 lands before v3 (a stale claim taken over): v3's bytes don't replace it and are removed.
    await t.claim(art, 4, { by: 'i' })
    await t.save(art, 4, shot(4))
    await t.save(art, 3, shot(3))
    got = await t.read(art)
    expect(got!.image.version).toBe(4)
    expect((await storage.walk(THUMBNAILS_OWNER)).map((f) => f.path)).toEqual([`/artifact/${art.id}/4.webp`])
  })

  it('reads many subjects at once, and drops a deleted one with its bytes', async () => {
    const { t, storage } = setup()
    const other = { kind: 'artifact' as const, id: 'art_02TEST' }
    for (const s of [art, other]) {
      await t.claim(s, 1, { by: 'i' })
      await t.save(s, 1, shot())
    }
    const m = await t.many('artifact', [art.id, other.id, 'art_missing'])
    expect([...m.keys()].sort()).toEqual([art.id, other.id])
    expect((await t.many('app', [art.id])).size).toBe(0)
    await t.drop(art)
    expect(await t.get(art)).toBeNull()
    expect(await t.read(art)).toBeNull()
    expect((await storage.walk(THUMBNAILS_OWNER)).map((f) => f.path)).toEqual([`/artifact/${other.id}/1.webp`])
    await t.drop(art) // idempotent
  })

  it('refuses subjects that are no ids (no paths on the files volume)', async () => {
    const { t } = setup()
    await expect(t.save({ kind: 'artifact', id: '../x' }, 1, shot())).rejects.toThrow(/not a thumbnail subject/)
  })
})
