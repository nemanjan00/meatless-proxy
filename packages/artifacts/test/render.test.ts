import { describe, expect, it } from 'vitest'
import { parseDelimited, renderFilePage, renderMarkdownPage, renderTablePage } from '../src/index.ts'

describe('artifact pages', () => {
  it('renders Markdown with tables and task lists, escaping raw HTML and dropping script links', () => {
    const html = renderMarkdownPage(
      [
        '# Q3 <b>report</b>',
        '',
        '| a | b |',
        '|---|---|',
        '| 1 | 2 |',
        '',
        '- [x] done',
        '',
        '<script>alert(1)</script>',
        '',
        '[click](javascript:alert(1)) ![chart](img/chart.png)',
      ].join('\n'),
      { title: 'Q3 <report>' },
    )
    expect(html).toContain('<title>Q3 &lt;report&gt;</title>')
    expect(html).toContain('<h1>Q3 &lt;b&gt;report&lt;/b&gt;</h1>')
    expect(html).toContain('<table>')
    expect(html).toContain('type="checkbox"')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toContain('javascript:')
    // Relative images resolve against the page.
    expect(html).toContain('src="img/chart.png"')
  })

  it('parses CSV with quotes, CRLF and a BOM', () => {
    expect(parseDelimited('﻿a,b\r\n"x, y","say ""hi"""\n3,', ',')).toEqual([
      ['a', 'b'],
      ['x, y', 'say "hi"'],
      ['3', ''],
    ])
    expect(parseDelimited('a\tb\n1\t2', '\t')).toEqual([
      ['a', 'b'],
      ['1', '2'],
    ])
    expect(parseDelimited('a\n1\n2\n3', ',', 2)).toEqual([['a'], ['1']])
  })

  it('a table page escapes cells and says when it is cut', () => {
    const rows = ['name,note', '<b>Ana</b>,"<img src=x onerror=alert(1)>"', ...Array.from({ length: 5001 }, (_, i) => `r${i},x`)]
    const html = renderTablePage(rows.join('\n'), { title: 'People', name: 'people.csv', downloadHref: 'people.csv?download=1' })
    expect(html).toContain('<th>name</th>')
    expect(html).toContain('&lt;b&gt;Ana&lt;/b&gt;')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('showing the first 5000 rows')
    expect(html).toContain('href="people.csv?download=1"')
  })

  it('a file page shows an image and a download', () => {
    const html = renderFilePage({
      title: 'Chart',
      name: 'chart.png',
      size: 2048,
      mime: 'image/png',
      imageSrc: 'chart.png',
      downloadHref: 'chart.png?download=1',
    })
    expect(html).toContain('<img src="chart.png"')
    expect(html).toContain('2.0 KB')
    expect(html).toContain('href="chart.png?download=1"')
  })
})
