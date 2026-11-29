import { describe, expect, it } from "vitest";
import { ConsumptionError } from "../../src/consumption/errors.js";
import { BacktestInputError } from "../../src/contracts/errors.js";
import { EleringError } from "../../src/elering/errors.js";
import { RangeValidationError } from "../../src/prices/range.js";
import { toToolErrorResult } from "../../src/tools/errors.js";

describe("toToolErrorResult", () => {
  it("maps BacktestInputError, ConsumptionError, RangeValidationError, and EleringError to isError", () => {
    const errors = [
      new BacktestInputError("bad contract input"),
      new ConsumptionError("bad csv"),
      new RangeValidationError("bad range"),
      new EleringError({ status: 400, messages: ["bad request"], url: "https://example.test" }),
    ];

    for (const error of errors) {
      expect(toToolErrorResult(error)).toEqual({
        isError: true,
        content: [{ type: "text", text: error.message }],
      });
    }
  });

  it("rethrows unexpected errors", () => {
    const unexpected = new TypeError("boom");
    expect(() => toToolErrorResult(unexpected)).toThrow(unexpected);
  });
});
