import type { ApiEntry, Json } from '@mp/api'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { Timeline, TimelineEntry, nestedCalls, pairToolResults } from '../src/components/history.tsx'

const entry = (meta: Record<string, Json>): ApiEntry => ({
  id: 'ent_s',
  parent: 'ent_p',
  kind: 'summary',
  content: { text: 'read three files: PAY-7 needs a refund', rewoundTo: 'ent_p', replacesTip: 'ent_t' },
  hash: 'h',
  meta,
  createdAt: new Date(0).toISOString(),
})

describe('summaries in the history', () => {
  it('shows a collapsed stretch with how much it replaced, and the summary', () => {
    render(
      <TimelineEntry item={{ entry: entry({ op: 'rewind', collapsedEntries: 5, collapsedToolCalls: 3, keptEntries: 2 }) }} />,
    )
    expect(screen.getByTestId('collapsed-stretch').textContent).toBe(
      'Collapsed 5 entries (3 tool calls): the detailed branch is kept',
    )
    expect(screen.getByText('read three files: PAY-7 needs a refund')).toBeTruthy()
  })

  it('shows a jump back as a rewind', () => {
    render(<TimelineEntry item={{ entry: entry({ op: 'rewind' }) }} />)
    expect(screen.queryByTestId('collapsed-stretch')).toBeNull()
    expect(screen.getByTestId('summary-entry').textContent).toContain('Rewound: the detailed branch is kept')
  })
})

describe('calls from code in the history', () => {
  const at = (n: number) => new Date(n * 1000).toISOString()
  const assistant: ApiEntry = {
    id: 'ent_a',
    parent: 'ent_u',
    kind: 'assistant',
    content: { text: null, toolCalls: [{ id: 'call_c', name: 'code.run', arguments: '{"language":"python"}' }] },
    hash: 'a',
    meta: {},
    createdAt: at(1),
  }
  const result: ApiEntry = {
    id: 'ent_r',
    parent: 'ent_a',
    kind: 'tool_result',
    content: { toolCallId: 'call_c', name: 'code.run', output: { result: '3000' } },
    hash: 'r',
    meta: { nestedCalls: 2, nestedTip: 'ent_n2' },
    createdAt: at(4),
  }
  const nested = (id: string, parent: string, seq: number, name: string): ApiEntry => ({
    id,
    parent,
    kind: 'tool_result',
    content: { toolCallId: `call_c.${seq}`, name, output: { rows: seq } },
    hash: id,
    meta: { aside: true, nestedIn: 'call_c', nestedSeq: seq, args: { sql: 'select 1' } },
    createdAt: at(1 + seq),
  })
  const n1 = nested('ent_n1', 'ent_a', 1, 'mcp.shop.execute_sql')
  const n2 = nested('ent_n2', 'ent_n1', 2, 'mcp.crm.list_customers')

  it('groups them under their code.run call, in order, and keeps them out of the timeline', () => {
    // Live, they arrive among the history's entries; on a reload, from the entry tree.
    const items = pairToolResults([assistant, n2, n1, result])
    expect(items.map((i) => i.entry.id)).toEqual(['ent_a'])
    expect(
      nestedCalls([n2, assistant, n1, n1])
        .get('call_c')!
        .map((e) => e.id),
    ).toEqual(['ent_n1', 'ent_n2'])
  })

  it('shows the count on the call, collapsed', () => {
    render(<Timeline entries={[assistant, result]} aside={[n1, n2]} technical />)
    expect(screen.getByTestId('nested-count').textContent).toBe('2 calls from code')
    expect(screen.getAllByTestId('tool-call')).toHaveLength(1)
  })
})
