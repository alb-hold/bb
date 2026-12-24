import { z } from "zod";

export const terminalCreateTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("thread"),
      threadId: z.string().min(1),
      /**
       * Which of the thread's environments the terminal opens in: the one it
       * runs in or one of its work environments. Absent means the one it runs
       * in, or, for a thread that runs in none, its only work environment; a
       * thread with several is refused until one is named.
       */
      environmentId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("environment"),
      environmentId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal("host_path"),
      hostId: z.string().min(1),
      cwd: z.string().trim().min(1).nullable(),
    })
    .strict(),
]);
export type TerminalCreateTarget = z.infer<typeof terminalCreateTargetSchema>;
