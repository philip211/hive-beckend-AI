import { readConfig } from '@hive/cell-kit'
import { createReceiptsCell } from './receipts.ts'

const cell = await createReceiptsCell(readConfig(process.env, { port: 7102 }))
await cell.start()
