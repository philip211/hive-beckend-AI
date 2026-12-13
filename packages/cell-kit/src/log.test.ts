import { describe, expect, it } from 'vitest'
import { createLog, HIDDEN } from './log.ts'

const lines = () => {
  const written: Record<string, unknown>[] = []
  const log = createLog({ cell: 'letok.orders.v1' }, { write: (line) => written.push(JSON.parse(line)) })
  return { log, written }
}

describe('the log', () => {
  it('writes no secret and no contact, whatever a cell passes, and keeps the identifiers an incident needs', () => {
    const { log, written } = lines()
    log.child({ instance: 'a1' }).error('sign-in for anna@example.com failed', {
      orderId: '01a26f79-0bed-78f2',
      password: 'hunter2',
      user: { email: 'anna@example.com', phone: '+48 600 100 200', name: 'Anna' },
      headers: { authorization: 'Bearer abc.def', 'x-hive-key': 'cust-7' },
      initData: 'query_id=AAE&user=%7B%7D&hash=ff',
      databaseUrl: 'postgres://letok:s3cret@127.0.0.1:6432/letok',
      note: 'token eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJhIn0.c2lnbmF0dXJl sent with Bearer Zm9vYmFy',
      error: new Error('connect to postgres://letok:s3cret@db failed for bob@example.org'),
    })
    const [line] = written
    const text = JSON.stringify(line)
    for (const secret of ['hunter2', 's3cret', 'anna@example.com', 'bob@example.org', '600 100 200', 'abc.def', 'Zm9vYmFy', 'eyJhbGci', 'query_id']) expect(text).not.toContain(secret)
    expect(line).toMatchObject({
      message: 'sign-in for [email] failed',
      orderId: '01a26f79-0bed-78f2',
      password: HIDDEN,
      user: { email: HIDDEN, phone: HIDDEN, name: 'Anna' },
      headers: { authorization: HIDDEN, 'x-hive-key': 'cust-7' },
      initData: HIDDEN,
      databaseUrl: 'postgres://letok:***@127.0.0.1:6432/letok',
      note: 'token [jwt] sent with Bearer ***',
      error: { name: 'Error', message: 'connect to postgres://letok:***@db failed for [email]' },
    })
    expect((line!.error as { stack: string }).stack).not.toContain('s3cret')
  })
})
