import { describe, expect, it } from "vitest";
import {
  AREA_NAMES,
  AREA_RESPONSE_KEYS,
  AREA_TIMEZONES,
  AREAS,
  DEFAULT_AREA,
  areaSchema,
} from "../../src/prices/areas.js";

describe("areas", () => {
  it("defines the four Nord Pool Baltic and Finnish areas with EE default", () => {
    expect(AREAS).toEqual(["EE", "FI", "LV", "LT"]);
    expect(DEFAULT_AREA).toBe("EE");
  });

  it("maps every area to timezone, response key, and human name", () => {
    for (const area of AREAS) {
      expect(areaSchema.parse(area)).toBe(area);
      expect(AREA_RESPONSE_KEYS[area]).toBe(area.toLowerCase());
      expect(AREA_NAMES[area].length).toBeGreaterThan(0);
    }
    expect(AREA_TIMEZONES.EE).toBe("Europe/Tallinn");
    expect(AREA_TIMEZONES.LV).toBe("Europe/Tallinn");
    expect(AREA_TIMEZONES.LT).toBe("Europe/Tallinn");
    expect(AREA_TIMEZONES.FI).toBe("Europe/Helsinki");
  });

  it("rejects unknown area codes", () => {
    expect(areaSchema.safeParse("SE").success).toBe(false);
    expect(areaSchema.safeParse("ee").success).toBe(false);
  });
});
