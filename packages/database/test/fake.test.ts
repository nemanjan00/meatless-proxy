import { fakeDatabaseAdapter } from '../src/index.ts'
import { databaseContract } from '../src/contract.ts'

databaseContract('fake', async () => {
  const orders = [1, 2, 3, 4, 5].map((id) => ({ id, status: id <= 3 ? 'paid' : 'open' }))
  const adapter = fakeDatabaseAdapter({ tables: { orders } })
  // The fake has no network: a dead host is one whose every use fails.
  const { UnavailableError } = await import('@mp/core')
  const connect = adapter.connect
  adapter.connect = (url) => {
    const c = connect(url)
    const fail = async () => {
      throw new UnavailableError('could not reach the database')
    }
    const live = url.includes('dead') ? { ...c, query: fail } : c
    return {
      ...live,
      query: async (q) => {
        q.signal?.throwIfAborted()
        return live.query(q)
      },
    }
  }
  return {
    adapter,
    url: 'fake://ana:example-pass@db.example.com/shop',
    password: 'example-pass',
    deadUrl: 'fake://ana:example-pass@dead.example.com/shop',
    orders: { name: 'orders', field: 'status' },
    all: 'from orders',
    byStatus: 'from orders where status = {{status}}',
    writes: ['drop orders'],
    wrong: 'from nothing',
    count: async () => orders.length,
  }
})
