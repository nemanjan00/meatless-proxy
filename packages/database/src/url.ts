import { ValidationError } from '@mp/core'

/** Parses a connection URL of one of these protocols. The error never repeats the URL: it holds a password. */
export function parseDatabaseUrl(url: string, protocols: string[], example: string): URL {
  const bad = () => new ValidationError(`the connection URL must look like ${example}`)
  let u: URL
  try {
    u = new URL(url)
  } catch {
    throw bad()
  }
  if (!protocols.includes(u.protocol) || !u.hostname) throw bad()
  return u
}
