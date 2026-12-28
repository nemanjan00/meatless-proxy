import { ValidationError } from '@mp/core'
import { describe, expect, it } from 'vitest'
import { bindText, type BoundParams, fillArgument, fillJson, placeholdersIn } from '../src/index.ts'

const params: BoundParams = {
  id: { type: 'string', value: 'a b' },
  n: { type: 'integer', value: 3 },
  ids: { type: 'number[]', value: [1, 2] },
  none: { type: 'string', value: null },
}

describe('placeholders', () => {
  it('finds them anywhere, once each', () => {
    expect(placeholdersIn({ a: ['{{ id }}', 'x{{n}}y{{id}}'], '{{k}}': 1 })).toEqual(['id', 'n', 'k'])
  })

  it('binds text with one marker per name', () => {
    expect(bindText('a = {{id}} and b < {{n}} or c = {{id}}', params, (n) => `$${n}`)).toEqual({
      text: 'a = $1 and b < $2 or c = $1',
      values: ['a b', 3],
      names: ['id', 'n'],
    })
    expect(() => bindText('{{toString}}', params, String)).toThrow(ValidationError)
  })

  it('fills an argument with scalars only', () => {
    expect(fillArgument('user:{{id}}:{{n}}', params)).toBe('user:a b:3')
    expect(() => fillArgument('{{ids}}', params)).toThrow(/list/)
    expect(() => fillArgument('{{none}}', params)).toThrow(/needs a value/)
  })

  it('fills whole JSON values, never keys, parts of strings or refused places', () => {
    expect(fillJson({ a: '{{ids}}', b: [{ c: '{{n}}' }], d: '{{none}}' }, params)).toEqual({ a: [1, 2], b: [{ c: 3 }], d: null })
    expect(() => fillJson({ '{{id}}': 1 }, params)).toThrow(/field name/)
    expect(() => fillJson({ a: 'x{{id}}' }, params)).toThrow(/whole value/)
    expect(() => fillJson({ s: '{{id}}' }, params, { refuse: (p) => (p[0] === 's' ? 'not here' : undefined) })).toThrow(
      'not here',
    )
  })
})
