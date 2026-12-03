import { z } from "zod";
import { BacktestInputError } from "./errors.js";

export const MIN_CONTRACTS = 1;
export const MAX_CONTRACTS = 10;

export const spotContractSchema = z.object({
  type: z.literal("spot"),
  name: z.string().trim().min(1).describe("Unique contract label (e.g. 'Current spot')."),
  marginCentsPerKwh: z
    .number()
    .describe(
      "Retailer margin in c/kWh quoted including today's VAT (may be 0 or negative); re-based to historical VAT for each delivery date.",
    ),
  monthlyFeeEur: z
    .number()
    .nonnegative()
    .describe(
      "Monthly standing fee in EUR quoted including today's VAT; re-based to historical VAT for each delivery month.",
    ),
  isCurrent: z
    .boolean()
    .optional()
    .describe("Set true on at most one contract to compute differences against it."),
});

export const fixedContractSchema = z.object({
  type: z.literal("fixed"),
  name: z.string().trim().min(1).describe("Unique contract label (e.g. '24-month fixed')."),
  priceCentsPerKwh: z
    .number()
    .nonnegative()
    .describe(
      "Fixed energy price in c/kWh quoted including today's VAT; re-based to historical VAT for each delivery date.",
    ),
  monthlyFeeEur: z
    .number()
    .nonnegative()
    .describe(
      "Monthly standing fee in EUR quoted including today's VAT; re-based to historical VAT for each delivery month.",
    ),
  isCurrent: z
    .boolean()
    .optional()
    .describe("Set true on at most one contract to compute differences against it."),
});

export const contractInputSchema = z.discriminatedUnion("type", [
  spotContractSchema,
  fixedContractSchema,
]);

export const contractsInputSchema = z
  .array(contractInputSchema)
  .min(MIN_CONTRACTS)
  .max(MAX_CONTRACTS)
  .describe(
    "1 to 10 Finnish electricity contracts (spot + margin or fixed price), quoted including today's VAT and re-based to historical VAT for each delivery date.",
  );

export type SpotContractInput = z.infer<typeof spotContractSchema>;
export type FixedContractInput = z.infer<typeof fixedContractSchema>;
export type ContractInput = z.infer<typeof contractInputSchema>;

export function hasSpotContract(contracts: readonly ContractInput[]): boolean {
  return contracts.some((contract) => contract.type === "spot");
}

export function validateContracts(contracts: readonly ContractInput[]): void {
  if (contracts.length < MIN_CONTRACTS || contracts.length > MAX_CONTRACTS) {
    throw new BacktestInputError(
      `Expected between ${String(MIN_CONTRACTS)} and ${String(MAX_CONTRACTS)} contracts, got ${String(contracts.length)}.`,
    );
  }

  const seenNames = new Set<string>();
  let currentCount = 0;

  for (const contract of contracts) {
    if (seenNames.has(contract.name)) {
      throw new BacktestInputError(
        `Duplicate contract name "${contract.name}": contract names must be unique.`,
      );
    }
    seenNames.add(contract.name);

    if (contract.isCurrent === true) {
      currentCount += 1;
      if (currentCount > 1) {
        throw new BacktestInputError("At most one contract may set isCurrent=true.");
      }
    }
  }
}
