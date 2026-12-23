import { existsSync } from "node:fs";
import { defineConfig } from "vitest/config";

const hasAppSources = existsSync(
  new URL("../../apps/app/src/app.css", import.meta.url),
);

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globalSetup: [
      "@get-bb/plugin-sdk/testing/vitest-global-setup",
      "./vitest.global-setup.ts",
    ],
    silent: "passed-only",
    name: "bb-plugin-thread-list",
    testTimeout: 20_000,
    hookTimeout: 20_000,
    include: ["**/*.test.{ts,tsx}"],
    exclude: [
      "node_modules/**",
      ...(hasAppSources ? [] : ["app/rows/compactChrome.layout.test.ts"]),
    ],
  },
});
