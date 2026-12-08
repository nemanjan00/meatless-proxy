import { ConflictError, ValidationError } from '@mp/core'
import { beforeEach, describe, expect, it } from 'vitest'
import { dockerRuntime } from '../src/index.ts'
import { MockDocker } from './mock-docker.ts'

let docker: MockDocker
const rt = () => dockerRuntime({ docker })

beforeEach(() => {
  docker = new MockDocker()
})

const spec = (name: string) => ({
  name,
  image: 'node:22',
  persistentVolumes: [{ name: 'app-todo-data', containerPath: '/data' }],
})

describe('persistent volumes', () => {
  it('mounts a labelled named volume that outlives the environment, until removeVolume', async () => {
    const r = rt()
    const env = await r.createEnv(spec('app-todo-r1'))
    const main = docker
      .callsTo('createContainer')
      .map((a) => a[0] as Record<string, any>)
      .find((o) => o.name === 'mp-app-todo-r1')!
    expect(main.HostConfig.Mounts).toContainEqual(
      expect.objectContaining({
        Type: 'volume',
        Source: 'mp-vol-app-todo-data',
        Target: '/data',
        VolumeOptions: { Labels: expect.objectContaining({ 'mp.volume': 'app-todo-data', 'mp.deployment': 'mp-' }) },
      }),
    )
    await r.destroyEnv(env.id)
    expect(docker.volumes.has('mp-vol-app-todo-data')).toBe(true)
    // The next environment gets the same volume; it can't be removed while mounted.
    const next = await r.createEnv(spec('app-todo-r2'))
    await expect(r.removeVolume!('app-todo-data')).rejects.toBeInstanceOf(ConflictError)
    await r.destroyEnv(next.id)
    await r.removeVolume!('app-todo-data')
    expect(docker.volumes.has('mp-vol-app-todo-data')).toBe(false)
    await r.removeVolume!('app-todo-data') // idempotent
  })

  it("never removes another deployment's volume, and refuses bad names", async () => {
    docker.volumes.set('mp-vol-shared', { Labels: { 'mp.deployment': 'other-', 'mp.managed': 'true' } })
    await expect(rt().removeVolume!('shared')).rejects.toBeInstanceOf(ConflictError)
    expect(docker.volumes.has('mp-vol-shared')).toBe(true)
    await expect(rt().removeVolume!('../x')).rejects.toBeInstanceOf(ValidationError)
    await expect(
      rt().createEnv({ ...spec('bad'), persistentVolumes: [{ name: 'Bad Name', containerPath: '/data' }] }),
    ).rejects.toBeInstanceOf(ValidationError)
  })
})
