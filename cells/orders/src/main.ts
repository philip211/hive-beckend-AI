import { readConfig } from '@hive/cell-kit'
import { createOrdersCell } from './orders.ts'

const cell = await createOrdersCell(readConfig(process.env, { port: 7101 }))
await cell.start()
