import { environmentTerminalPath, type TerminalClientMessage, type TerminalServerMessage } from '@mp/api'
import { FitAddon } from '@xterm/addon-fit'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { RotateCw } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button.tsx'
import { cn } from '@/lib/utils.ts'

/** Where the socket stands, for the status line. */
type Status = { state: 'connecting' } | { state: 'connected' } | { state: 'closed'; reason: string }

/** Linear's dark greys and named colours (docs/stylebook.md), as the terminal's palette. */
const THEME = {
  background: '#0b0c20',
  foreground: '#d0d6e0',
  cursor: '#7170ff',
  cursorAccent: '#0b0c20',
  selectionBackground: '#34343a',
  black: '#191a1b',
  red: '#eb5757',
  green: '#27a644',
  yellow: '#f0bf00',
  blue: '#4ea7fc',
  magenta: '#7170ff',
  cyan: '#00b8cc',
  white: '#d0d6e0',
  brightBlack: '#62666d',
  brightRed: '#eb5757',
  brightGreen: '#27a644',
  brightYellow: '#f0bf00',
  brightBlue: '#4ea7fc',
  brightMagenta: '#828fff',
  brightCyan: '#00b8cc',
  brightWhite: '#f7f8f8',
}

/** The socket URL of an environment's terminal, on the harness's own origin. */
const socketUrl = (envId: string) =>
  `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${environmentTerminalPath(envId)}`

/**
 * An interactive shell in the environment's main container: xterm.js over the harness WebSocket. Keystrokes
 * go up as `input`, the size as `resize` (on fit and whenever the box changes), and the shell's output comes
 * back as `output` until `exit`.
 */
export default function EnvTerminal({ envId }: { envId: string }) {
  const box = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<Status>({ state: 'connecting' })
  const [attempt, setAttempt] = useState(0)

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` reconnects (Reconnect bumps it)
  useEffect(() => {
    const el = box.current
    if (!el) return
    setStatus({ state: 'connecting' })
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: 12,
      theme: THEME,
      scrollback: 5000,
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el)
    let closed = false
    let ws: WebSocket | null = null
    const send = (m: TerminalClientMessage) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m))
    }
    const refit = () => {
      try {
        fit.fit()
      } catch {
        return
      }
      send({ type: 'resize', cols: term.cols, rows: term.rows })
    }
    const close = (reason: string) => {
      if (closed) return
      closed = true
      setStatus({ state: 'closed', reason })
    }
    try {
      ws = new WebSocket(socketUrl(envId))
    } catch (e) {
      close(e instanceof Error ? e.message : 'could not connect')
    }
    if (ws) {
      ws.onopen = () => refit()
      ws.onmessage = (evt) => {
        let m: TerminalServerMessage
        try {
          m = JSON.parse(String(evt.data)) as TerminalServerMessage
        } catch {
          return
        }
        if (m.type === 'ready') {
          setStatus({ state: 'connected' })
          refit()
          term.focus()
        } else if (m.type === 'output') term.write(m.data)
        else if (m.type === 'exit') close(m.reason || (m.code !== null ? `exited with code ${m.code}` : 'ended'))
      }
      ws.onclose = (evt) => close(evt.reason || (evt.code === 1000 ? 'closed' : 'disconnected'))
      ws.onerror = () => close('could not connect')
    }
    const input = term.onData((data) => send({ type: 'input', data }))
    const observer = new ResizeObserver(() => refit())
    observer.observe(el)
    refit()
    return () => {
      closed = true
      observer.disconnect()
      input.dispose()
      ws?.close(1000, 'closed')
      term.dispose()
    }
  }, [envId, attempt])

  return (
    <div className="flex flex-col gap-2" data-testid="env-terminal">
      <div className="flex min-h-7 items-center gap-2 text-micro">
        <span
          className={cn(
            'size-1.5 shrink-0 rounded-full',
            status.state === 'connected'
              ? 'bg-[var(--green)]'
              : status.state === 'connecting'
                ? 'bg-[var(--status-running)]'
                : 'bg-fg-quaternary',
          )}
        />
        <span className="min-w-0 truncate text-fg-tertiary" data-testid="env-terminal-status">
          {status.state === 'closed' ? `Closed: ${status.reason}` : status.state === 'connected' ? 'Connected' : 'Connecting…'}
        </span>
        {status.state === 'closed' && (
          <Button variant="ghost" size="sm" className="ml-auto h-7 px-2" onClick={() => setAttempt((n) => n + 1)}>
            <RotateCw /> Reconnect
          </Button>
        )}
      </div>
      <div ref={box} className="h-[50vh] min-h-64 overflow-hidden rounded-md border bg-[#0b0c20] p-2" />
    </div>
  )
}
