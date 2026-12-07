import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/unit/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          testTimeout: 30_000,
          setupFiles: ["tests/setup-env.ts"],
        },
      },
      {
        test: {
          name: "functional",
          include: ["tests/functional/**/*.test.ts"],
          testTimeout: 120_000,
          setupFiles: ["tests/setup-env.ts"],
        },
      },
      {
        test: {
          name: "live",
          include: ["tests/live/**/*.test.ts"],
          testTimeout: 120_000,
          setupFiles: ["tests/setup-env.ts"],
        },
      },
    ],
  },
});
