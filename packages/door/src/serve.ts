import { createServer } from 'node:http'
import { createDoor, type DoorOptions, type Door } from './door.ts'

/**
 * A door on a port of its own: every request to the port goes through door.pass. The hive does not
 * open one in production any more (since the single quota, every outside request comes through the
 * entrance), but a door is easiest to try over real HTTP, so the tests use it.
 */

export type ServedDoor = Omit<Door, 'pass'> & {
  port: number
  close: () => Promise<void>
}

export type ServeOptions = Partial<Omit<DoorOptions, 'name' | 'cell'>> & {
  port: number
  host?: string
  name: string
}

export const serveDoor = async ({ port, host = '127.0.0.1', name, app = 'app', from = 'front', sloMs = 1_000, ...rest }: ServeOptions): Promise<ServedDoor> => {
  const door = createDoor({ app, cell: name, name, from, sloMs, ...rest })
  const server = createServer((incoming, response) => door.pass(incoming, response))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve())
  })
  const address = server.address()
  const { pass: _pass, ...kept } = door
  return {
    ...kept,
    port: typeof address === 'object' && address ? address.port : port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      }),
  }
}
