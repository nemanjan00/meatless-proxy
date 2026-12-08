/**
 * Fake key-shaped values for tests, built at run time so the repo holds no literal that looks like a key
 * (`npm run check:secrets` would flag one). Deterministic per seed; never a real key.
 */
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** `length` pseudo-random characters from `alphabet`, the same for the same seed. */
export function fakeChars(length: number, seed = 1, alphabet = ALNUM): string {
  let x = Math.imul(seed, 2654435761) >>> 0 || 1
  let out = ''
  for (let i = 0; i < length; i++) {
    x ^= x << 13
    x >>>= 0
    x ^= x >>> 17
    x ^= x << 5
    x >>>= 0
    out += alphabet[x % alphabet.length]
  }
  return out
}

/** A fake key: `prefix` and a random tail, e.g. `fakeKey('sk-proj-', 48)`. */
export const fakeKey = (prefix: string, length: number, seed = 1, alphabet = ALNUM) => prefix + fakeChars(length, seed, alphabet)
