import { Type } from 'typebox'
import { defineEvent } from '../bus.ts'

/** An order was accepted and stored. Published by cells/orders through its outbox. */
export const OrderCreated = defineEvent(
  { app: 'letok', cell: 'orders', event: 'created', version: 1 },
  Type.Object(
    {
      orderId: Type.String({ minLength: 1 }),
      customerId: Type.String({ minLength: 1 }),
      /** Total in minor units (kopecks, cents): money is never a float. */
      totalMinor: Type.Integer({ minimum: 0 }),
      currency: Type.String({ pattern: '^[A-Z]{3}$' }),
      items: Type.Array(
        Type.Object(
          { sku: Type.String({ minLength: 1 }), quantity: Type.Integer({ minimum: 1 }), priceMinor: Type.Integer({ minimum: 0 }) },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    },
    { additionalProperties: false },
  ),
)

/** A receipt was issued for an order. Published by cells/receipts in reaction to OrderCreated. */
export const ReceiptIssued = defineEvent(
  { app: 'letok', cell: 'receipts', event: 'issued', version: 1 },
  Type.Object(
    {
      receiptId: Type.String({ minLength: 1 }),
      orderId: Type.String({ minLength: 1 }),
      totalMinor: Type.Integer({ minimum: 0 }),
      currency: Type.String({ pattern: '^[A-Z]{3}$' }),
    },
    { additionalProperties: false },
  ),
)

/** Every business event type, for the JSON Schema registry. */
export const EVENTS = [OrderCreated, ReceiptIssued]
