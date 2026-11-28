import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "live",
    include: ["test/live/**/*.test.ts"],
    testTimeout: 30_000,
  },
});
