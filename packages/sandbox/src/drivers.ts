/**
 * The kernel drivers: small programs that run inside the sandbox container and turn a long-lived
 * `python3` or `node` process into a notebook-style kernel. They read one JSON request per line on
 * stdin (`{"id": 1, "code": "..."}`) and answer with a frame on stdout: `\x1e<token>{json}\n`.
 * Anything else a cell writes straight to the file descriptors (a subprocess, `os.write`) arrives
 * around the frames as raw output. `print` and `console.log` are captured inside the driver, capped
 * at a size, and returned in the frame.
 *
 * Frames:
 *   { ready: true, pid, language, version }
 *   { id, stdout, stderr, stdoutTotal, stderrTotal, result?, error? }
 *   { call, cell, token, tool, args }       a tool call from the running cell (code mode)
 *
 * Code mode: a request may carry `tools: { token, hash, list? }`, the cell's capability token and the bindings
 * (`list`, sent again only when they changed). The driver then defines `tools` for the cell. A call writes a
 * `call` frame with the token and blocks (Python) or awaits (Node) the harness's answer, one JSON line on stdin:
 * `{ reply, ok, value? , error? }`. The token is cleared when the cell ends, so calls from a thread or a timer that
 * outlive the cell fail at once (and the harness refuses any token but the running cell's).
 *
 * The token comes as the first argument and the output cap (characters per stream) as the second.
 */

/** Separates frames from raw output. */
export const FRAME_MARK = '\x1e'

export const PYTHON_DRIVER = String.raw`
import ast, asyncio, inspect, io, json, keyword, linecache, os, re, sys, threading, traceback

TOKEN = sys.argv[1]
MAX = int(sys.argv[2]) if len(sys.argv) > 2 else 20000
try:
    os.setpgrp()
except Exception:
    pass

proto_in = os.fdopen(os.dup(0), 'r', encoding='utf-8')
proto_out = os.fdopen(os.dup(1), 'w', encoding='utf-8')
_null = os.open(os.devnull, os.O_RDONLY)
os.dup2(_null, 0)
sys.stdin = open(os.devnull)

class Capture(io.TextIOBase):
    def __init__(self):
        self.parts, self.size, self.total = [], 0, 0
    def writable(self):
        return True
    def write(self, s):
        s = str(s)
        self.total += len(s)
        if self.size < MAX:
            keep = s[: MAX - self.size]
            self.parts.append(keep)
            self.size += len(keep)
        return len(s)
    def text(self):
        return ''.join(self.parts)

def _jsonable(o):
    for attr in ('to_dict', 'tolist', 'item'):
        f = getattr(o, attr, None)
        if callable(f):
            try:
                return f('records') if attr == 'to_dict' and hasattr(o, 'columns') else f()
            except TypeError:
                return f()
    if isinstance(o, (set, frozenset, tuple)):
        return list(o)
    if hasattr(o, 'isoformat'):
        return o.isoformat()
    return str(o)

_frame_lock = threading.Lock()
def frame(obj):
    with _frame_lock:
        sys.__stdout__.flush()
        sys.__stderr__.flush()
        proto_out.write('\x1e' + TOKEN + json.dumps(obj, default=_jsonable) + '\n')
        proto_out.flush()

g = {'__name__': '__main__', '__builtins__': __builtins__}
FLAGS = getattr(ast, 'PyCF_ALLOW_TOP_LEVEL_AWAIT', 0)

# ── Code mode: the harness's tools, called over this kernel's own stdin/stdout ──
class ToolError(Exception):
    """A tool called from code failed or was refused; the message says why."""

class NoToolError(ToolError, AttributeError):
    """No tool at that path: still an AttributeError (hasattr, getattr with a default), with a message that helps."""

_cell = {'token': None, 'id': None, 'older': ()}
_call_lock = threading.Lock()
_seq = [0]

def _tool_call(name, args):
    with _call_lock:
        if _cell['token'] is None:
            raise ToolError('tool calls only work while the cell that makes them runs')
        # A thread an earlier cell started doesn't get this cell's token.
        if threading.current_thread() in _cell['older']:
            raise ToolError('tool calls only work while the cell that makes them runs (this thread is from an earlier cell)')
        _seq[0] += 1
        k = _seq[0]
        frame({'call': k, 'cell': _cell['id'], 'token': _cell['token'], 'tool': name, 'args': args})
        while True:
            line = proto_in.readline()
            if not line:
                raise ToolError('the harness closed the connection')
            if not line.strip():
                continue
            msg = json.loads(line)
            if msg.get('reply') == k:
                break
    if not msg.get('ok'):
        raise ToolError(msg.get('error') or ('%s failed' % name))
    return msg.get('value')

_PYTYPES = {'str': str, 'int': int, 'float': float, 'bool': bool, 'list': list, 'dict': dict}

def _make_fn(b):
    names = {p['py']: p['name'] for p in b['params'] if p.get('py')}
    required = [p['name'] for p in b['params'] if p.get('required')]
    def fn(*args, **kwargs):
        if b.get('refused'):
            raise ToolError(b['refused'])
        payload = {}
        if args:
            if len(args) == 1 and isinstance(args[0], dict):
                payload.update(args[0])
            else:
                raise TypeError('%s takes its arguments by name: %s' % (b['name'], b['python']))
        for k, v in kwargs.items():
            payload[names.get(k, k)] = v
        payload = {k: v for k, v in payload.items() if v is not None or k in required}
        return _tool_call(b['name'], payload)
    leaf = b['path'][-1]
    fn.__name__ = leaf
    fn.__qualname__ = 'tools.' + '.'.join(b['path'])
    fn.__module__ = 'tools'
    fn.__doc__ = b['doc']
    try:
        P = inspect.Parameter
        ps = [P(p['py'], P.KEYWORD_ONLY, default=(P.empty if p.get('required') else None),
                annotation=_PYTYPES.get(p.get('pytype'), P.empty)) for p in b['params'] if p.get('py')]
        if any(not p.get('py') for p in b['params']):
            ps.append(P('more', P.VAR_KEYWORD))
        fn.__signature__ = inspect.Signature(ps)
    except Exception:
        pass
    return fn

class _Namespace:
    def __init__(self, path):
        self._path = path
    def __repr__(self):
        names = sorted(k for k in vars(self) if not k.startswith('_'))
        return '<tools%s: %s>' % (''.join('.' + p for p in self._path), ', '.join(names))
    def __dir__(self):
        return sorted(k for k in vars(self) if not k.startswith('_'))
    def __getattr__(self, name):
        # Only for names that aren't there: say so plainly, rather than "'_Tools' object has no attribute".
        if name.startswith('_'):
            raise AttributeError(name)
        # A server or tool by its real name (getattr(tools, 'clients-db'), tools['clients-db']): the binding's
        # identifier is that name with other characters as _ (clients_db), as in tools.search's call column.
        alt = re.sub(r'[^A-Za-z0-9_]', '_', name) or '_'
        if alt[0].isdigit():
            alt = '_' + alt
        if keyword.iskeyword(alt):
            alt = alt + '_'
        if alt != name and alt in vars(self):
            return vars(self)[alt]
        path = '.'.join(['tools'] + self._path + [name])
        raise NoToolError("%s: no such tool here (not in this session's tools). tools.search('%s') lists what code can call" % (path, name))

_Namespace.__getitem__ = lambda self, name: getattr(self, name)

class _Tools(_Namespace):
    """The tools of this session, callable from code: tools.<namespace>.<tool>(arg=...). The value is the
tool's output (parsed JSON); a failure raises tools.ToolError. tools.search('words') finds tools,
tools.describe('name') gives one's signature and description, tools.call('name', {args}) calls one by name."""
    ToolError = ToolError
    def __init__(self, bindings):
        _Namespace.__init__(self, [])
        self._bindings = bindings
        for b in bindings:
            fn = _make_fn(b)
            for path in [b['path']] + list(b.get('aliases') or []):
                node = self
                for i, seg in enumerate(path[:-1]):
                    nxt = vars(node).get(seg)
                    if not isinstance(nxt, _Namespace):
                        nxt = _Namespace(path[: i + 1])
                        setattr(node, seg, nxt)
                    node = nxt
                setattr(node, path[-1], fn)
    def _find(self, name):
        # A name as the tool's own (mcp.my-server.tool) or a path (my_server.tool), with or without mcp. and with
        # - or _ in the server's name. Live, a cell described my-server.<tool> (no mcp.) and got 'no tool'.
        n = (name[6:] if name.startswith('tools.') else name).replace('-', '_')
        for b in self._bindings:
            forms = [b['name'].replace('-', '_')] + ['.'.join(p) for p in [b['path']] + list(b.get('aliases') or [])]
            if n in forms or 'mcp.' + n in forms:
                return b
        # A tool of that name on another server (sentry.search_issues asked for as other.sentry__search_issues).
        tail = n.split('.')[-1].split('__')[-1]
        near = ['tools.' + '.'.join(b['path']) for b in self._bindings if b['path'][-1].split('__')[-1] == tail]
        raise ToolError('no tool %s here: %stools.search() lists them' % (name, 'did you mean %s? ' % ', '.join(near[:3]) if near else ''))
    def search(self, query='', limit=20):
        """Tools whose name or description has every word of query: [{call, tool, summary, writes, also?}]
(also: other paths the same tool answers to, e.g. tools.mcp.<server>.<tool>)."""
        words = [w for w in str(query or '').lower().split() if w]
        out = []
        for b in self._bindings:
            if b.get('refused'):
                continue
            aliases = ['tools.' + '.'.join(p) for p in (b.get('aliases') or [])]
            hay = (b['name'] + ' ' + '.'.join(b['path']) + ' ' + ' '.join(aliases) + ' ' + b['doc']).lower()
            if all(w in hay for w in words):
                t = {'call': 'tools.' + '.'.join(b['path']), 'tool': b['name'], 'summary': b['summary'], 'writes': b['writes']}
                if aliases:
                    t['also'] = aliases
                out.append(t)
        return out[:limit] if limit else out
    def list(self, query=''):
        """Every tool (or the ones matching query), like search without a limit."""
        return self.search(query, 0)
    def call(self, name, args=None, **kwargs):
        """Calls a tool by its name or path, as describe takes it: tools.call('mcp.server.tool', {'arg': 1})."""
        # Live, a cell called tools.call(name, args), a form other harnesses have, and got 'no such tool'.
        node = self
        for seg in self._find(name)['path']:
            node = vars(node)[seg]
        return node(args, **kwargs) if args is not None else node(**kwargs)
    def describe(self, name):
        """A tool's signature and description, by its name (fs.read, mcp.server.tool) or its path (tools.fs.read)."""
        b = self._find(name)
        return b['python'] + '\n\n' + b['doc']
    def help(self, name=None):
        print(self.describe(name) if name else _Tools.__doc__ + '\n\n' + '\n'.join(
            '%s  %s' % (t['call'], t['summary']) for t in self.search('', 0)))

_tools_obj = [None]
def _set_tools(spec):
    if 'list' in spec:
        _tools_obj[0] = _Tools(spec['list'])
    if _tools_obj[0] is not None:
        g['tools'] = _tools_obj[0]

def run_maybe_async(value):
    if inspect.iscoroutine(value):
        return asyncio.run(value)
    return value

def format_error(name):
    et, ev, tb = sys.exc_info()
    te = traceback.TracebackException(et, ev, tb)
    te.stack = traceback.StackSummary.from_list([f for f in te.stack if f.filename != '<string>'])
    return ''.join(te.format())

def run(n, code, spec=None):
    out, err = Capture(), Capture()
    sys.stdout, sys.stderr = out, err
    result, error = None, None
    name = '<cell %d>' % n
    linecache.cache[name] = (len(code), None, code.splitlines(True), name)
    if spec:
        _set_tools(spec)
        with _call_lock:
            _cell['token'], _cell['id'] = spec.get('token'), n
            _cell['older'] = frozenset(t for t in threading.enumerate() if t is not threading.main_thread())
    try:
        tree = ast.parse(code, name, 'exec')
        last = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last = ast.Expression(tree.body.pop().value)
        run_maybe_async(eval(compile(tree, name, 'exec', flags=FLAGS), g))
        if last is not None:
            value = run_maybe_async(eval(compile(last, name, 'eval', flags=FLAGS), g))
            if value is not None:
                g['_'] = value
                result = repr(value)
    except SystemExit as e:
        error = 'SystemExit: %s (the kernel keeps running)' % (e.code,)
    except BaseException:
        error = format_error(name)
    finally:
        sys.stdout, sys.stderr = sys.__stdout__, sys.__stderr__
        # The cell's token ends with it: a thread still calling tools afterwards gets ToolError.
        with _call_lock:
            _cell['token'], _cell['id'], _cell['older'] = None, None, ()
    res = {'id': n, 'stdout': out.text(), 'stderr': err.text(), 'stdoutTotal': out.total, 'stderrTotal': err.total}
    if result is not None:
        res['result'] = result if len(result) <= MAX else result[:MAX]
        res['resultTotal'] = len(result)
    if error is not None:
        res['error'] = error[-MAX:]
    return res

frame({'ready': True, 'pid': os.getpid(), 'language': 'python', 'version': sys.version.split()[0]})
while True:
    line = proto_in.readline()
    if not line:
        break
    if not line.strip():
        continue
    req = json.loads(line)
    if 'reply' in req:
        continue
    frame(run(req.get('id', 0), req.get('code', ''), req.get('tools')))
`

/**
 * Builds the `tools` object of a Node cell (code mode) from the bindings the harness sends: plain objects of async
 * functions by path, plus `search`, `list`, `describe` and `help`. JavaScript source (no backticks), shared by the
 * Node driver and the test runtime's fake kernels: `(list, call, ToolError) => tools`, where `call(name, args)`
 * returns a promise of the tool's value.
 */
export const NODE_TOOLS = String.raw`(function makeTools(list, call, ToolError) {
  const tools = {}
  // A name as the tool's own (mcp.my-server.tool) or a path (my_server.tool), with or without mcp. and with - or _
  // in the server's name; else tools of that name on other servers are suggested.
  const find = (name) => {
    const n = String(name).replace(/^tools\./, '').replace(/-/g, '_')
    const b = list.find((x) => {
      const forms = [x.name.replace(/-/g, '_')].concat([x.path].concat(x.aliases || []).map((p) => p.join('.')))
      return forms.includes(n) || forms.includes('mcp.' + n)
    })
    if (b) return b
    const tail = n.split('.').pop().split('__').pop()
    const near = list.filter((x) => x.path[x.path.length - 1].split('__').pop() === tail).map((x) => 'tools.' + x.path.join('.'))
    throw new ToolError('no tool ' + name + ' here: ' + (near.length ? 'did you mean ' + near.slice(0, 3).join(', ') + '? ' : '') + 'tools.search() lists them')
  }
  for (const b of list) {
    const fn = (args) => {
      if (b.refused) return Promise.reject(new ToolError(b.refused))
      if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args)))
        return Promise.reject(new TypeError(b.name + ' takes one object of named arguments: ' + b.node))
      const payload = {}
      for (const [k, v] of Object.entries(args || {})) if (v !== undefined) payload[k] = v
      return call(b.name, payload)
    }
    Object.defineProperty(fn, 'name', { value: b.path[b.path.length - 1] })
    fn.description = b.doc
    fn.signature = b.node
    fn.toString = () => b.node + '\n\n' + b.doc
    for (const path of [b.path].concat(b.aliases || [])) {
      let node = tools
      for (const seg of path.slice(0, -1)) {
        if (!node[seg] || typeof node[seg] !== 'object') node[seg] = {}
        node = node[seg]
      }
      node[path[path.length - 1]] = fn
    }
  }
  const search = (query, limit) => {
    const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean)
    const out = list
      .filter((b) => {
        if (b.refused) return false
        const also = (b.aliases || []).map((p) => 'tools.' + p.join('.')).join(' ')
        const hay = (b.name + ' ' + b.path.join('.') + ' ' + also + ' ' + b.doc).toLowerCase()
        return words.every((w) => hay.includes(w))
      })
      .map((b) => {
        const t = { call: 'tools.' + b.path.join('.'), tool: b.name, summary: b.summary, writes: b.writes }
        if (b.aliases && b.aliases.length) t.also = b.aliases.map((p) => 'tools.' + p.join('.'))
        return t
      })
    return limit === 0 ? out : out.slice(0, limit || 20)
  }
  const hidden = {
    ToolError,
    search,
    list: (query) => search(query, 0),
    describe: (name) => { const b = find(name); return b.node + '\n\n' + b.doc },
    // A tool by its name or path, as describe takes it: await tools.call('mcp.server.tool', { arg }).
    call: (name, args) => {
      try {
        return find(name).path.reduce((node, seg) => node[seg], tools)(args)
      } catch (e) {
        return Promise.reject(e)
      }
    },
    help: (name) => {
      if (name) return console.log(hidden.describe(name))
      console.log('The tools of this session, callable from code: await tools.<namespace>.<tool>({ arg }). The value is the tool output (parsed JSON); a failure rejects with tools.ToolError. tools.search(words) finds tools, tools.describe(name) gives one\'s signature and description, tools.call(name, { arg }) calls one by name.\n\n' +
        search('', 0).map((t) => t.call + '  ' + t.summary).join('\n'))
    },
  }
  for (const [k, v] of Object.entries(hidden)) Object.defineProperty(tools, k, { value: v, enumerable: false })
  // A name that isn't there throws a ToolError that says so, rather than "cannot read properties of undefined" one
  // step later. Symbols, then (await), toJSON, inspect and _-names pass through, so printing and awaiting still work.
  const PASS = new Set(['then', 'toJSON', 'inspect', 'constructor', 'asymmetricMatch', 'nodeType', 'length'])
  const guard = (obj, path) => {
    for (const [k, v] of Object.entries(obj)) if (v && typeof v === 'object') obj[k] = guard(v, path.concat(k))
    return new Proxy(obj, {
      get(t, k, r) {
        if (typeof k !== 'string' || k in t || PASS.has(k) || k.startsWith('_') || k.startsWith('@@')) return Reflect.get(t, k, r)
        // A server or tool by its real name (tools['clients-db']): its binding is the identifier (clients_db).
        let alt = k.replace(/[^A-Za-z0-9_]/g, '_') || '_'
        if (/^[0-9]/.test(alt)) alt = '_' + alt
        if (alt !== k && alt in t) return Reflect.get(t, alt, r)
        throw new ToolError(['tools'].concat(path, k).join('.') + ": no such tool here (not in this session's tools). tools.search('" + k + "') lists what code can call")
      },
    })
  }
  return guard(tools, [])
})`

export const NODE_DRIVER = String.raw`
const vm = require('node:vm')
const util = require('node:util')
const path = require('node:path')
const readline = require('node:readline')
const { createRequire } = require('node:module')

const TOKEN = process.argv[1]
const MAX = Number(process.argv[2] || 20000)
let processTopLevelAwait = null
try {
  processTopLevelAwait = require('internal/repl/await').processTopLevelAwait
} catch {}

const realOut = process.stdout.write.bind(process.stdout)
const frame = (obj) => realOut('\x1e' + TOKEN + JSON.stringify(obj) + '\n')

// Code mode: the harness's tools, called over this kernel's own stdin/stdout.
class ToolError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ToolError'
  }
}
const makeTools = ${NODE_TOOLS}
// Each cell runs in its own async scope: a timer or promise it left behind keeps that cell's (expired) token, so it
// can't borrow a later cell's.
const { AsyncLocalStorage } = require('node:async_hooks')
const cellScope = new AsyncLocalStorage()
let toolsObj = null
let callSeq = 0
const waiting = new Map()
const toolCall = (name, args) => {
  const c = cellScope.getStore()
  if (!c || !c.token) return Promise.reject(new ToolError('tool calls only work while the cell that makes them runs'))
  const k = ++callSeq
  return new Promise((resolve, reject) => {
    waiting.set(k, { resolve, reject, name })
    try {
      frame({ call: k, cell: c.id, token: c.token, tool: name, args })
    } catch (e) {
      waiting.delete(k)
      reject(new TypeError(name + ': arguments must be JSON: ' + (e && e.message)))
    }
  })
}

function capture() {
  const c = { parts: [], size: 0, total: 0 }
  c.write = (s) => {
    s = String(s)
    c.total += s.length
    if (c.size < MAX) {
      const keep = s.slice(0, MAX - c.size)
      c.parts.push(keep)
      c.size += keep.length
    }
  }
  c.text = () => c.parts.join('')
  return c
}

// Output of the running cell; output after a cell (timers, promises) goes to the raw streams.
let current = null
const { Writable } = require('node:stream')
const sink = (streamName) =>
  new Writable({
    decodeStrings: false,
    write(chunk, _enc, cb) {
      if (current) current[streamName].write(chunk)
      else if (streamName === 'stdout') realOut(chunk)
      else process.stderr.write(chunk)
      cb()
    },
  })
const cellConsole = new console.Console({ stdout: sink('stdout'), stderr: sink('stderr') })

const ctx = vm.createContext({
  console: cellConsole,
  require: createRequire(path.join(process.cwd(), '[cell]')),
  process, Buffer, URL, URLSearchParams, TextEncoder, TextDecoder, AbortController, AbortSignal,
  setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, queueMicrotask,
  structuredClone, atob, btoa, fetch, performance,
})

// Errors from the cell, without the driver's own frames.
const show = (e) =>
  e && typeof e === 'object' && 'stack' in e
    ? String(e.stack)
        .split('\n')
        .filter((l) => !/^\s+at .*(node:vm|\[eval\]|node:internal\/process)/.test(l))
        .join('\n')
    : 'Uncaught ' + util.inspect(e)
process.on('uncaughtException', (e) => (current ? current.stderr.write(show(e) + '\n') : process.stderr.write(show(e) + '\n')))
process.on('unhandledRejection', (e) => (current ? current.stderr.write(show(e) + '\n') : process.stderr.write(show(e) + '\n')))

async function run(n, code, spec, scope) {
  current = { stdout: capture(), stderr: capture() }
  if (spec) {
    if (spec.list) toolsObj = makeTools(spec.list, toolCall, ToolError)
    if (toolsObj) ctx.tools = toolsObj
  }
  const filename = 'cell-' + n
  let result, error
  try {
    let script
    let wrapped = false
    try {
      script = new vm.Script(code, { filename })
    } catch (e) {
      const t = e && e.name === 'SyntaxError' && processTopLevelAwait ? processTopLevelAwait(code) : null
      if (!t) throw e
      script = new vm.Script(t, { filename })
      wrapped = true
    }
    let value = script.runInContext(ctx, { displayErrors: false })
    if (wrapped) value = (await value)?.value
    if (value !== undefined) {
      ctx._ = value
      result = util.inspect(value, { depth: 4, maxArrayLength: 200, maxStringLength: MAX, breakLength: 100 })
    }
  } catch (e) {
    error = show(e)
  }
  // The cell's token ends with it: a timer or promise still calling tools afterwards gets a ToolError.
  scope.token = null
  const c = current
  current = null
  const res = { id: n, stdout: c.stdout.text(), stderr: c.stderr.text(), stdoutTotal: c.stdout.total, stderrTotal: c.stderr.total }
  if (result !== undefined) {
    res.result = result.slice(0, MAX)
    res.resultTotal = result.length
  }
  if (error !== undefined) res.error = error.slice(-MAX)
  return res
}

frame({ ready: true, pid: process.pid, language: 'node', version: process.version })
const rl = readline.createInterface({ input: process.stdin, terminal: false })
let queue = Promise.resolve()
rl.on('line', (line) => {
  if (!line.trim()) return
  const req = JSON.parse(line)
  if (req.reply !== undefined) {
    const w = waiting.get(req.reply)
    if (!w) return
    waiting.delete(req.reply)
    if (req.ok) w.resolve(req.value)
    else w.reject(new ToolError(req.error || w.name + ' failed'))
    return
  }
  const scope = { token: (req.tools && req.tools.token) || null, id: req.id || 0 }
  queue = queue.then(() => cellScope.run(scope, () => run(req.id || 0, req.code || '', req.tools, scope))).then(frame)
})
rl.on('close', () => queue.then(() => process.exit(0)))
`

/**
 * Lists the regular files under a directory as JSON lines `[path, size, mtimeMs]`, paths relative
 * and without a leading slash. Links are skipped. Used to see what a cell changed when the files are
 * copied into the sandbox rather than mounted.
 */
export const MANIFEST_SCRIPT = `
import json, os, sys
root = sys.argv[1]
for base, dirs, files in os.walk(root):
    dirs[:] = [d for d in dirs if not os.path.islink(os.path.join(base, d))]
    for f in files:
        p = os.path.join(base, f)
        try:
            st = os.lstat(p)
        except OSError:
            continue
        if not os.path.isfile(p) or os.path.islink(p):
            continue
        print(json.dumps([os.path.relpath(p, root), st.st_size, st.st_mtime_ns // 1000000]))
`
