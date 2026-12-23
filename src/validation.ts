import { z } from 'zod';

const numeric = z.preprocess((value) => {
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return value;
}, z.number().finite());

export const latSchema = numeric.refine((value) => value >= -90 && value <= 90, 'Latitude must be between -90 and 90.');
export const lngSchema = numeric.refine((value) => value >= -180 && value <= 180, 'Longitude must be between -180 and 180.');
const moneySchema = numeric.refine((value) => value >= 0 && value <= 1_000_000, 'Amount must be between 0 and 1,000,000.');
const centsSchema = numeric.refine(
  (value) => Number.isInteger(value) && value >= 0 && value <= 100_000_000,
  'total_cents must be a non-negative integer.',
);

export const idParamSchema = z.object({ id: z.string().min(1).max(100) });

export const nearSchema = z.object({
  lat: latSchema,
  lng: lngSchema,
});

export const evalActorsSchema = z.object({
  riders: z.coerce.number().int().min(0).max(500),
  restaurants: z.coerce.number().int().min(0).max(100),
  customers: z.coerce.number().int().min(0).max(2000),
  near: nearSchema,
  rider_capacity: z.coerce.number().int().min(1).max(10).optional().default(2),
});

export const registerSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(128),
  role: z.enum(['customer', 'restaurant', 'rider']).optional().default('customer'),
  name: z.string().trim().min(1).max(80).optional(),
  restaurant_name: z.string().trim().min(1).max(120).optional(),
  address: z.string().trim().max(300).optional(),
  lat: latSchema.optional(),
  lng: lngSchema.optional(),
  capacity: z.coerce.number().int().min(1).max(10).optional().default(2),
});

export const loginSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(128),
});

// ------------------------------- Orders ------------------------------------

const itemSchema = z.union([
  z.string().trim().min(1).max(160),
  z
    .object({
      name: z.string().trim().min(1).max(160).optional(),
      title: z.string().trim().min(1).max(160).optional(),
      qty: numeric.optional(),
      quantity: numeric.optional(),
      price: moneySchema.optional(),
      unit_price: moneySchema.optional(),
    })
    .passthrough(),
]);

const dropoffSchema = z.object({
  lat: latSchema,
  lng: lngSchema,
  address: z.string().trim().max(300).optional(),
});

export const createOrderSchema = z.object({
  restaurant_id: z.string().trim().min(1).max(100).optional(),
  restaurantId: z.string().trim().min(1).max(100).optional(),
  items: z.array(itemSchema).max(100).optional(),
  total: moneySchema.optional(),
  total_amount: moneySchema.optional(),
  amount: moneySchema.optional(),
  total_cents: centsSchema.optional(),
  currency: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{3}$/, 'Currency must be a 3-letter code.')
    .transform((value) => value.toUpperCase())
    .optional(),
  dropoff: dropoffSchema.optional(),
  dropoff_lat: latSchema.optional(),
  dropoff_lng: lngSchema.optional(),
  dropoff_address: z.string().trim().max(300).optional(),
  notes: z.string().max(500).optional(),
  batchable: z.boolean().optional(),
});

export const orderStatusSchema = z
  .object({
    status: z.string().optional(),
    action: z.string().optional(),
    to: z.string().optional(),
    reason: z.string().trim().max(300).optional(),
    cancel_reason: z.string().trim().max(300).optional(),
  })
  .superRefine((value, ctx) => {
    const raw = value.status ?? value.action ?? value.to;
    if (raw === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'status is required.' });
    } else if (!['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'].includes(raw.trim().toUpperCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'status must be one of ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED.',
      });
    }
  })
  .transform((value) => ({
    ...value,
    resolvedStatus: (value.status ?? value.action ?? value.to)!.trim().toUpperCase() as
      | 'ACCEPTED'
      | 'READY'
      | 'PICKED_UP'
      | 'DELIVERED'
      | 'CANCELLED',
  }));

export const locationSchema = z.preprocess(
  (value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      return {
        ...record,
        lat: record.lat ?? record.latitude,
        lng: record.lng ?? record.longitude,
      };
    }
    return value;
  },
  z.object({ lat: latSchema, lng: lngSchema, accuracy_m: numeric.optional() }),
);

export const acceptOfferSchema = z.object({}).passthrough().optional().default({});

export const webhookSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().min(1).max(100),
    amount: moneySchema,
    currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/)
      .transform((value) => value.toUpperCase())
      .optional(),
  }),
});

export const supportAskSchema = z
  .object({
    question: z.string().max(2000).optional(),
    message: z.string().max(2000).optional(),
    query: z.string().max(2000).optional(),
    order_id: z.string().trim().min(1).max(100).optional(),
    orderId: z.string().trim().min(1).max(100).optional(),
  })
  .transform((value) => ({
    question: (value.question ?? value.message ?? value.query ?? '').trim(),
    order_id: value.order_id ?? value.orderId,
  }))
  .superRefine((value, ctx) => {
    if (value.question.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['question'], message: 'question is required.' });
    }
  });

export const classifyDelaysSchema = z
  .object({
    order_ids: z.array(z.string().min(1).max(100)).max(500).optional(),
    include_delivered: z.boolean().optional().default(false),
  })
  .optional()
  .default({ include_delivered: false });

export const surgeQuerySchema = z.object({ lat: latSchema, lng: lngSchema });

export type EvalActorsInput = z.infer<typeof evalActorsSchema>;
export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type OrderStatusInput = z.infer<typeof orderStatusSchema>;
export type LocationInput = z.infer<typeof locationSchema>;
export type WebhookInput = z.infer<typeof webhookSchema>;
export type SupportAskInput = z.infer<typeof supportAskSchema>;

export function zodDetails(error: z.ZodError) {
  return error.issues.map((issue) => ({
    path: issue.path.join('.'),
    message: issue.message,
    code: issue.code,
  }));
}
