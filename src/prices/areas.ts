import { z } from "zod";

export const AREAS = ["EE", "FI", "LV", "LT"] as const;

export type Area = (typeof AREAS)[number];

export type LowercaseArea = Lowercase<Area>;

export const DEFAULT_AREA: Area = "EE";

export const areaSchema = z.enum(AREAS);

export const AREA_TIMEZONES: Readonly<Record<Area, string>> = {
  EE: "Europe/Tallinn",
  FI: "Europe/Helsinki",
  LV: "Europe/Tallinn",
  LT: "Europe/Tallinn",
};

export const AREA_RESPONSE_KEYS: Readonly<Record<Area, LowercaseArea>> = {
  EE: "ee",
  FI: "fi",
  LV: "lv",
  LT: "lt",
};

export const AREA_NAMES: Readonly<Record<Area, string>> = {
  EE: "Estonia",
  FI: "Finland",
  LV: "Latvia",
  LT: "Lithuania",
};
