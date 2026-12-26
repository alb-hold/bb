export const DEFAULTS = {
  appVersion: "0.0.0-dev",
  buildCommit: "unknown",
  logLevel: { prod: "info", dev: "debug" },
  secretToken: { dev: "dev-secret" },
} as const;
