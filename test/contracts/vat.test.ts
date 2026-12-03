import { describe, expect, it } from "vitest";
import { FI_VAT_PERIODS, vatRateAt } from "../../src/contracts/vat.js";

describe("Finnish electricity VAT table (Europe/Helsinki delivery date)", () => {
  it("starts every dated VAT change on the 1st of a month so monthly fee VAT is uniform per month", () => {
    for (const period of FI_VAT_PERIODS) {
      if (period.fromDate !== null) {
        expect(period.fromDate).toMatch(/^\d{4}-\d{2}-01$/);
      }
    }
  });
  it("applies 24% before 2022-12-01 and 10% starting 2022-12-01 00:00 EET", () => {
    expect(vatRateAt(new Date("2022-11-30T21:59:59Z"))).toBe(0.24); // 2022-11-30 23:59:59+02:00
    expect(vatRateAt(new Date("2022-11-30T22:00:00Z"))).toBe(0.1); // 2022-12-01 00:00:00+02:00
  });

  it("applies 10% through 2023-04-30 and returns to 24% on 2023-05-01 00:00 EEST", () => {
    expect(vatRateAt(new Date("2023-04-30T20:59:59Z"))).toBe(0.1); // 2023-04-30 23:59:59+03:00
    expect(vatRateAt(new Date("2023-04-30T21:00:00Z"))).toBe(0.24); // 2023-05-01 00:00:00+03:00
  });

  it("applies 24% through 2024-08-31 and 25.5% starting 2024-09-01 00:00 EEST", () => {
    expect(vatRateAt(new Date("2024-08-31T20:59:59Z"))).toBe(0.24); // 2024-08-31 23:59:59+03:00
    expect(vatRateAt(new Date("2024-08-31T21:00:00Z"))).toBe(0.255); // 2024-09-01 00:00:00+03:00
  });

  it("rejects a non-finite timestamp instead of guessing a rate", () => {
    expect(() => vatRateAt(new Date(Number.NaN))).toThrow("finite timestamp");
  });
});
