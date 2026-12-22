# bb SDK: spend

5 methods of `spend`: spend.
Call one from a script with `await tools.bb({ method, args })`. Never pass `signal`.
Generated from the SDK's types by `scripts/generate-sdk-catalog.mjs`; do not edit.

## spend.analysisPayload

`args` (optional):

```ts
{
  from?: string;
  to?: string;
}
```

Returns: `{ payload: string; sha256: string; rows: number; windowFrom: string; windowTo: string; }`

## spend.assessments

`args` (optional):

```ts
{
  topic?: string;
}
```

Returns: `{ assessments: { topic: string; requestedAt: number; windowFrom: string; windowTo: string; payloadSha256: string; response: string; host: string; threadId: string; }[]; }`

## spend.backfill

`args` (optional):

```ts
{
}
```

Returns: `{ threadsScanned: number; usageEventsScanned: number; contributionsApplied: number; threadsHistoryComplete: number; threadsHistoryPartial: number; }`

## spend.recordAssessment

`args`:

```ts
{
  host: string;
  payloadSha256: string;
  requestedAt: number;
  response: string;
  threadId: string;
  topic: string;
  windowFrom: string;
  windowTo: string;
}
```

Returns: `{ topic: string; requestedAt: number; windowFrom: string; windowTo: string; payloadSha256: string; response: string; host: string; threadId: string; }`

## spend.rollup

`args` (optional):

```ts
{
  from?: string;
  groupBy?: "day" | "model" | "provider" | "thread";
  providerId?: string;
  threadId?: string;
  to?: string;
}
```

Returns: `{ rows: { day: string; threadId: string; providerId: string; model: string; inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number; totalTokens: number; weightedUnits: number; turns: number; firstEventAt: number; lastEventAt: number; costUsd: number | nu…`

## Types named above

### SpendAnalysisPayloadArgs

```ts
{
  from?: string;
  to?: string;
}
```

### SpendAssessmentListArgs

```ts
{
  topic?: string;
}
```

### SpendBackfillArgs

```ts
{
}
```

### SpendRecordAssessmentArgs

```ts
{
  host: string;
  payloadSha256: string;
  requestedAt: number;
  response: string;
  threadId: string;
  topic: string;
  windowFrom: string;
  windowTo: string;
}
```

### SpendRollupArgs

```ts
{
  from?: string;
  groupBy?: "day" | "model" | "provider" | "thread";
  providerId?: string;
  threadId?: string;
  to?: string;
}
```
