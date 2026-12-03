import { z } from "zod";

export const eleringSlotSchema = z.object({
  timestamp: z.number().int(),
  price: z.number(),
});

export type EleringSlot = z.infer<typeof eleringSlotSchema>;

const eleringFailureSchema = z.object({
  success: z.literal(false),
  messages: z.array(z.string()).optional(),
});

export const eleringCurrentPriceResponseSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    data: z.array(eleringSlotSchema),
  }),
  eleringFailureSchema,
]);

export const eleringPricesResponseSchema = z.discriminatedUnion("success", [
  z.object({
    success: z.literal(true),
    data: z.object({
      fi: z.array(eleringSlotSchema),
    }),
  }),
  eleringFailureSchema,
]);

export const eleringErrorBodySchema = z.object({
  status: z.string().optional(),
  messages: z.array(z.string()).optional(),
});
