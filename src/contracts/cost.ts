import type { ConsumptionRow } from "../consumption/datahub-csv.js";
import type { EleringSlot } from "../elering/schemas.js";
import { eleringSlotDurationMs } from "../elering/slots.js";
import {
  eurPerMwhToCentsPerKwh,
  formatLocalDateTime,
  roundCentsPerKwh,
  roundEur,
  roundKwh,
} from "../prices/format.js";
import { getLocalMidnight, listLocalMonths, type LocalMonthWindow } from "../prices/range.js";
import { HELSINKI_TZ } from "../prices/timezone.js";
import { BacktestInputError } from "./errors.js";
import { hasSpotContract, validateContracts, type ContractInput } from "./schemas.js";
import { vatRateAt, vatRateAtMs } from "./vat.js";

export interface PriceInterval {
  startMs: number;
  endMs: number;
  centsPerKwh: number;
}

export interface ContractMonthResult {
  month: string;
  kWh: number;
  energyEur: number;
  feesEur: number;
  totalEur: number;
}

export interface ContractPricingResult {
  name: string;
  type: ContractInput["type"];
  isCurrent: boolean;
  totalEur: number;
  energyEur: number;
  monthlyFeesEur: number;
  effectiveCentsPerKwh: number | null;
  differenceVsCurrentEur?: number | undefined;
  /** differenceVsCurrentEur scaled to 365 days, in EUR. */
  yearlyDifferenceVsCurrentEur?: number | undefined;
  months: ContractMonthResult[];
}

export interface PricingResult {
  totalKwh: number;
  periodDays: number;
  consumptionWeightedSpotCentsPerKwh: number | null;
  contracts: ContractPricingResult[];
}

export interface PriceContractsOptions {
  intervals: readonly ConsumptionRow[];
  rangeStart: Date;
  rangeEnd: Date;
  contracts: readonly ContractInput[];
  eleringSlots?: readonly EleringSlot[] | undefined;
  quotedAt: Date;
}

interface MonthAccumulator {
  window: LocalMonthWindow;
  daysCovered: number;
  kwh: number;
  energyEurByContract: number[];
}

export interface EvaluatedContract {
  inputIndex: number;
  unroundedTotalEur: number;
  result: ContractPricingResult;
}

/**
 * Floor a UTC timestamp (ms) to the start of the Elering price slot that covers it,
 * using 60-minute slots before ELERING_15M_SWITCH_TIMESTAMP_SECONDS and 15-minute slots from it onward.
 */
export function alignToPriceSlotStartMs(timestampMs: number): number {
  const slotMs = eleringSlotDurationMs(Math.floor(timestampMs / 1000));
  return Math.floor(timestampMs / slotMs) * slotMs;
}

export function eleringSlotsToPriceIntervals(slots: readonly EleringSlot[]): PriceInterval[] {
  const sorted = [...slots].sort((a, b) => a.timestamp - b.timestamp);
  const intervals: PriceInterval[] = [];

  for (const slot of sorted) {
    const startMs = slot.timestamp * 1000;
    const prev = intervals[intervals.length - 1];
    if (prev !== undefined && prev.startMs === startMs) {
      continue;
    }
    const durationMs = eleringSlotDurationMs(slot.timestamp);
    intervals.push({
      startMs,
      endMs: startMs + durationMs,
      centsPerKwh: eurPerMwhToCentsPerKwh(slot.price),
    });
  }

  return intervals;
}

/**
 * Count local calendar days covered by `[rangeStartMs, rangeEndMs)` inside a Helsinki month.
 * Iterates local days for partial months so 23h and 25h DST days each count as 1.0 calendar day.
 */
export function computeMonthDaysCovered(
  month: LocalMonthWindow,
  rangeStartMs: number,
  rangeEndMs: number,
): number {
  const monthStartMs = month.start.getTime();
  const monthEndMs = month.end.getTime();
  const clippedStart = Math.max(rangeStartMs, monthStartMs);
  const clippedEnd = Math.min(rangeEndMs, monthEndMs);
  if (clippedStart >= clippedEnd) {
    return 0;
  }
  if (clippedStart === monthStartMs && clippedEnd === monthEndMs) {
    return month.daysInMonth;
  }

  let daysCovered = 0;
  for (let day = 1; day <= month.daysInMonth; day += 1) {
    const dayStartMs = getLocalMidnight(month.year, month.monthNumber, day, HELSINKI_TZ).getTime();
    const dayEndMs =
      day === month.daysInMonth
        ? monthEndMs
        : getLocalMidnight(month.year, month.monthNumber, day + 1, HELSINKI_TZ).getTime();
    const overlapMs = Math.min(clippedEnd, dayEndMs) - Math.max(clippedStart, dayStartMs);
    if (overlapMs > 0) {
      daysCovered += overlapMs / (dayEndMs - dayStartMs);
    }
  }
  return daysCovered;
}

function throwMissingPriceError(intervalStartMs: number): never {
  const startDate = new Date(intervalStartMs);
  throw new BacktestInputError(
    `Missing FI spot price coverage for consumption interval starting at ${startDate.toISOString()} (${formatLocalDateTime(startDate, HELSINKI_TZ)} ${HELSINKI_TZ}).`,
  );
}

function computeSpotCentsPerKwh(
  interval: ConsumptionRow,
  priceIntervals: readonly PriceInterval[],
  startCursor: number,
): { spotCentsPerKwh: number; nextCursor: number } {
  let cursor = startCursor;
  while (
    cursor < priceIntervals.length &&
    (priceIntervals[cursor]?.endMs ?? 0) <= interval.startMs
  ) {
    cursor += 1;
  }

  let coveredUntil = interval.startMs;
  let weightedSum = 0;
  let scan = cursor;

  while (scan < priceIntervals.length) {
    const slot = priceIntervals[scan];
    if (slot === undefined || slot.startMs >= interval.endMs) {
      break;
    }
    const overlapStart = Math.max(interval.startMs, slot.startMs);
    const overlapEnd = Math.min(interval.endMs, slot.endMs);
    if (overlapStart > coveredUntil) {
      throwMissingPriceError(interval.startMs);
    }
    if (overlapEnd > coveredUntil) {
      weightedSum += slot.centsPerKwh * (overlapEnd - coveredUntil);
      coveredUntil = overlapEnd;
    }
    scan += 1;
  }

  if (coveredUntil < interval.endMs) {
    throwMissingPriceError(interval.startMs);
  }

  return {
    spotCentsPerKwh: weightedSum / interval.durationMs,
    nextCursor: cursor,
  };
}

function initMonthAccumulators(
  rangeStart: Date,
  rangeEnd: Date,
  contractCount: number,
): MonthAccumulator[] {
  const rangeStartMs = rangeStart.getTime();
  const rangeEndMs = rangeEnd.getTime();
  return listLocalMonths(rangeStart, rangeEnd, HELSINKI_TZ).map((window) => ({
    window,
    daysCovered: computeMonthDaysCovered(window, rangeStartMs, rangeEndMs),
    kwh: 0,
    energyEurByContract: Array.from({ length: contractCount }, () => 0),
  }));
}

function applyIntervalToContracts(
  interval: ConsumptionRow,
  contracts: readonly ContractInput[],
  bucket: MonthAccumulator,
  spotExVatCentsPerKwh: number,
  quoteVatMultiplier: number,
  deliveryVatMultiplier: number,
): void {
  for (let i = 0; i < contracts.length; i += 1) {
    const contract = contracts[i];
    if (contract === undefined) {
      continue;
    }
    const cents =
      contract.type === "spot"
        ? interval.kwh *
          (spotExVatCentsPerKwh + contract.marginCentsPerKwh / quoteVatMultiplier) *
          deliveryVatMultiplier
        : interval.kwh * (contract.priceCentsPerKwh / quoteVatMultiplier) * deliveryVatMultiplier;
    bucket.energyEurByContract[i] = (bucket.energyEurByContract[i] ?? 0) + cents / 100;
  }
}

function assertIntervalsInRange(
  intervals: readonly ConsumptionRow[],
  rangeStartMs: number,
  rangeEndMs: number,
): void {
  for (const interval of intervals) {
    if (interval.startMs < rangeStartMs || interval.endMs > rangeEndMs) {
      throw new Error(
        `Consumption interval at ${new Date(interval.startMs).toISOString()} falls outside the requested range; callers must select intervals inside it.`,
      );
    }
  }
}

function accumulateEnergyCosts(
  intervals: readonly ConsumptionRow[],
  contracts: readonly ContractInput[],
  accumulators: readonly MonthAccumulator[],
  priceIntervals: readonly PriceInterval[] | null,
  quoteVatMultiplier: number,
): { totalKwh: number; totalSpotInclVatCents: number } {
  let monthIndex = 0;
  let priceCursor = 0;
  let totalKwh = 0;
  let totalSpotInclVatCents = 0;

  for (const interval of intervals) {
    while (
      monthIndex < accumulators.length &&
      (accumulators[monthIndex]?.window.end.getTime() ?? 0) <= interval.startMs
    ) {
      monthIndex += 1;
    }
    const bucket = accumulators[monthIndex];
    if (bucket === undefined) {
      // Unreachable after assertIntervalsInRange; narrows the type.
      throw new Error(
        `No month bucket for interval at ${new Date(interval.startMs).toISOString()}.`,
      );
    }

    const deliveryVatMultiplier = 1 + vatRateAtMs(interval.startMs);
    let spotExVatCentsPerKwh = 0;
    if (priceIntervals !== null) {
      const resolved = computeSpotCentsPerKwh(interval, priceIntervals, priceCursor);
      priceCursor = resolved.nextCursor;
      spotExVatCentsPerKwh = resolved.spotCentsPerKwh;
      // Negative spot prices receive the same (1 + VAT) multiplier because VAT is netted
      // at invoice level, making a negative price a larger credit.
      totalSpotInclVatCents += interval.kwh * spotExVatCentsPerKwh * deliveryVatMultiplier;
    }

    bucket.kwh += interval.kwh;
    totalKwh += interval.kwh;
    applyIntervalToContracts(
      interval,
      contracts,
      bucket,
      spotExVatCentsPerKwh,
      quoteVatMultiplier,
      deliveryVatMultiplier,
    );
  }

  return { totalKwh, totalSpotInclVatCents };
}

function evaluateContract(
  contract: ContractInput,
  contractIndex: number,
  accumulators: readonly MonthAccumulator[],
  totalKwh: number,
  quoteVatMultiplier: number,
): EvaluatedContract {
  const feeBaseEur = contract.monthlyFeeEur / quoteVatMultiplier;
  let totalEnergyEur = 0;
  let totalFeesEur = 0;
  const months: ContractMonthResult[] = accumulators.map((acc) => {
    const energyEur = acc.energyEurByContract[contractIndex] ?? 0;
    const monthFeeEur = feeBaseEur * (1 + vatRateAtMs(acc.window.start.getTime()));
    const feesEur = (monthFeeEur * acc.daysCovered) / acc.window.daysInMonth;
    totalEnergyEur += energyEur;
    totalFeesEur += feesEur;
    return {
      month: acc.window.month,
      kWh: roundKwh(acc.kwh),
      energyEur: roundEur(energyEur),
      feesEur: roundEur(feesEur),
      totalEur: roundEur(energyEur + feesEur),
    };
  });

  const totalEur = totalEnergyEur + totalFeesEur;
  return {
    inputIndex: contractIndex,
    unroundedTotalEur: totalEur,
    result: {
      name: contract.name,
      type: contract.type,
      isCurrent: contract.isCurrent === true,
      totalEur: roundEur(totalEur),
      energyEur: roundEur(totalEnergyEur),
      monthlyFeesEur: roundEur(totalFeesEur),
      effectiveCentsPerKwh: totalKwh > 0 ? roundCentsPerKwh((totalEur * 100) / totalKwh) : null,
      months,
    },
  };
}

export function rankWithDifferences(
  evaluated: readonly EvaluatedContract[],
  periodDays: number,
): ContractPricingResult[] {
  const currentEntry = evaluated.find((entry) => entry.result.isCurrent);
  const sorted = [...evaluated].sort(
    (a, b) => a.unroundedTotalEur - b.unroundedTotalEur || a.inputIndex - b.inputIndex,
  );

  return sorted.map((entry): ContractPricingResult => {
    if (currentEntry === undefined) {
      return entry.result;
    }
    const diffEur = entry.unroundedTotalEur - currentEntry.unroundedTotalEur;
    return {
      ...entry.result,
      differenceVsCurrentEur: roundEur(diffEur),
      ...(periodDays > 0
        ? { yearlyDifferenceVsCurrentEur: roundEur((diffEur * 365) / periodDays) }
        : {}),
    };
  });
}

export function priceContracts(options: PriceContractsOptions): PricingResult {
  validateContracts(options.contracts);

  const quoteVatMultiplier = 1 + vatRateAt(options.quotedAt);
  const needsSpot = hasSpotContract(options.contracts);
  const priceIntervals = needsSpot
    ? eleringSlotsToPriceIntervals(options.eleringSlots ?? [])
    : null;

  const accumulators = initMonthAccumulators(
    options.rangeStart,
    options.rangeEnd,
    options.contracts.length,
  );
  const periodDays = accumulators.reduce((sum, acc) => sum + acc.daysCovered, 0);
  assertIntervalsInRange(
    options.intervals,
    options.rangeStart.getTime(),
    options.rangeEnd.getTime(),
  );

  const { totalKwh, totalSpotInclVatCents } = accumulateEnergyCosts(
    options.intervals,
    options.contracts,
    accumulators,
    priceIntervals,
    quoteVatMultiplier,
  );

  const evaluated = options.contracts.map((contract, index) =>
    evaluateContract(contract, index, accumulators, totalKwh, quoteVatMultiplier),
  );
  const ranked = rankWithDifferences(evaluated, periodDays);

  const consumptionWeightedSpotCentsPerKwh =
    needsSpot && totalKwh > 0 ? roundCentsPerKwh(totalSpotInclVatCents / totalKwh) : null;

  return {
    totalKwh: roundKwh(totalKwh),
    periodDays,
    consumptionWeightedSpotCentsPerKwh,
    contracts: ranked,
  };
}
