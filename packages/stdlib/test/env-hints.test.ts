import { describe, expect, it } from 'vitest'
import { argvOf, execHint, gitHint, parseRepoRequests, plainSleep } from '../src/tools/env.ts'

describe('env.exec hints for git', () => {
  it('says how to get a repository when git over https has no credentials, or a copy is read-only', () => {
    expect(gitHint("fatal: could not read Username for 'https://gitlab.example.com': No such device or address")).toContain(
      'env.up { repos',
    )
    expect(gitHint("error: cannot open '/repos/app/.git/FETCH_HEAD': Read-only file system")).toContain('read-only')
    expect(gitHint('error: pathspec did not match')).toBeUndefined()
  })
})

describe('env.exec hints for a read-only git history and for pkill -f', () => {
  it('says the history is mounted read-only, and how to work, when git fails writing it', () => {
    for (const err of [
      "fatal: Unable to create '/srv/git/example.com/acme/app/worktrees/app/index.lock': Read-only file system",
      'error: could not write config file /workspace/.git/config: Read-only file system',
      "fatal: cannot lock ref 'refs/stash': Unable to create '/srv/git/example.com/acme/app/refs/stash.lock': Read-only file system",
    ]) {
      const hint = gitHint(err)
      expect(hint).toContain('mounted read-only')
      expect(hint).toContain('git.commit')
    }
    // A read-only file of the app itself is not git's.
    expect(gitHint("touch: cannot touch '/repos/app@main/x': Read-only file system")).toBeUndefined()
    // A fetch in a ref's copy keeps its own hint.
    expect(gitHint("error: cannot open '/repos/app/.git/FETCH_HEAD': Read-only file system")).toContain('pinned')
  })

  it('a quick exit 143 of a command with pkill -f or pgrep -f says the pattern matched its own shell', () => {
    const r = { exitCode: 143, durationMs: 45, stdout: '', stderr: '' }
    for (const cmd of ['pkill -f "python app.py"', 'pkill -9 -f node; node server.js', 'pgrep -af uvicorn | head'])
      expect(execHint(['sh', '-c', cmd], r)).toContain("pkill -f '^python app.py'")
    expect(execHint(['sh', '-c', 'pkill node'], r)).toBeUndefined()
    expect(execHint(['sh', '-c', 'pkill -f node'], { ...r, durationMs: 60_000 })).toBeUndefined()
    expect(execHint(['sh', '-c', 'pkill -f node'], { ...r, exitCode: 1 })).toBeUndefined()
    // Other failures still get the git hints.
    expect(
      execHint(['git', 'stash'], {
        ...r,
        exitCode: 128,
        stderr: "fatal: Unable to create '/srv/git/x/index.lock': Read-only file system",
      }),
    ).toContain('mounted read-only')
  })

  it('tells a plain sleep from other commands', () => {
    for (const cmd of [
      ['sleep', '5'],
      ['sh', '-c', 'sleep 5'],
      ['sh', '-c', ' sleep 2.5 '],
      ['sleep', '10s'],
    ])
      expect(plainSleep(cmd)).toBe(true)
    for (const cmd of [['sh', '-c', 'sleep 5 && curl localhost:3000'], ['npm', 'test'], ['sleep']])
      expect(plainSleep(cmd)).toBe(false)
  })
})

describe('env.exec argv', () => {
  it('runs a list as it is, a string through sh -c, and a string holding a JSON list as that list', () => {
    expect(argvOf(['npm', 'test'])).toEqual(['npm', 'test'])
    expect(argvOf('ls | wc -l')).toEqual(['sh', '-c', 'ls | wc -l'])
    expect(argvOf(' ["sh","-c","which psql || echo no"] ')).toEqual(['sh', '-c', 'which psql || echo no'])
    // Shell test brackets and lists that aren't all strings stay shell commands.
    expect(argvOf('[ -f a ] && echo y')).toEqual(['sh', '-c', '[ -f a ] && echo y'])
    expect(argvOf('[1, 2]')).toEqual(['sh', '-c', '[1, 2]'])
    expect(argvOf('[ -d /x ]')).toEqual(['sh', '-c', '[ -d /x ]'])
  })

  it('a git hint also comes from stdout, when the command sent stderr there', () => {
    expect(gitHint("x\nfatal: could not read Username for 'https://gitlab.com': No such device or address")).toContain(
      'env.up { repos',
    )
  })
})

describe('env.exec with no environment', () => {
  it('starts the default profile when there is no checkout, and runs a string through sh -c', async () => {
    const { stack } = await import('./helpers.ts')
    const t = await stack()
    const r = await t.call('env.exec', { cmd: 'curl -s https://example.com | wc -c' })
    expect(r.isError).toBeFalsy()
    expect(t.containers.created).toHaveLength(1)
    expect(t.containers.calls.at(-1)!.cmd).toEqual(['sh', '-c', 'curl -s https://example.com | wc -c'])
  })
})

describe('env.up repos', () => {
  it("an empty list says to leave repos out for this session's checkouts, or name projects", () => {
    expect(parseRepoRequests([])).toContain('leave it out')
    expect(parseRepoRequests(['prj_1'])).toEqual([{ target: 'prj_1', primary: false }])
  })
})
