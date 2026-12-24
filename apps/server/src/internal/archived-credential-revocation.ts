import {
  getLatestStoredTurnProviderError,
  getStoredTurnStartCreatedAt,
} from "@bb/db";
import { providerErrorInfoSchema } from "@bb/domain";
import { z } from "zod";
import type { AppDeps } from "../types.js";

const terminalProviderErrorDataSchema = z.object({
  willRetry: z.boolean().optional(),
  errorInfo: providerErrorInfoSchema.optional(),
});

export function isArchivedCredentialRevocation(
  db: AppDeps["db"],
  threadId: string,
  turnId: string,
  archivedAt: number,
): boolean {
  const turnStartCreatedAt = getStoredTurnStartCreatedAt(db, {
    threadId,
    turnId,
  });
  const latestProviderError = getLatestStoredTurnProviderError(db, {
    threadId,
    turnId,
  });
  let isUnauthorized = false;
  try {
    const terminalError = terminalProviderErrorDataSchema.safeParse(
      JSON.parse(latestProviderError?.data ?? "null"),
    );
    isUnauthorized =
      terminalError.success &&
      terminalError.data.willRetry !== true &&
      terminalError.data.errorInfo?.category === "unauthorized";
  } catch {
    isUnauthorized = false;
  }
  return (
    turnStartCreatedAt !== null &&
    turnStartCreatedAt <= archivedAt &&
    latestProviderError !== null &&
    latestProviderError.createdAt >= archivedAt &&
    isUnauthorized
  );
}
