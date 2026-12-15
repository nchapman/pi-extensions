// Dedicated config so this model-spawning tuner never runs under plain
// `npm test` (children hit real endpoints — tests must stay model-free).
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["scripts/tune-sampling.ts"],
    testTimeout: 24 * 60 * 60_000,
    hookTimeout: 60 * 60_000,
    silent: false,
  },
});
