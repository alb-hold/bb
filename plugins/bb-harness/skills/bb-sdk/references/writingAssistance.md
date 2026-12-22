# bb SDK: writingAssistance

5 methods of `writingAssistance`: writingAssistance.
Call one from a script with `await tools.bb({ method, args })`. Never pass `signal`.
Generated from the SDK's types by `scripts/generate-sdk-catalog.mjs`; do not edit.

## writingAssistance.correct

`args`:

```ts
{
  complete: boolean;
  context: string;
  target: string;
}
```

Returns: `{ status: "ok"; edits: { start: number; end: number; original: string; replacement: string; category: "spelling" | "grammar" | "punctuation" | "capitalization" | "structure" | "speech-recognition" | "word-choice" | "formatting"; confidence: "high" | "medium" | "low"; semanticImpact: "none" | "possi…`

## writingAssistance.editVocabulary

`args`:

```ts
{
  add: string[];
  ifMissing: "fail" | "ignore";
  remove: string[];
}
```

Returns: `{ settings: { mode: "prompt" | "natural" | "developer" | "verbatim" | "polished" | "literal-code"; typingCorrection: "automatic" | "off" | "suggest"; dictationFormatting: boolean; vocabulary: string[]; dailyCorrectionLimit: number; dailyDictationMinutes: number; }; usage: { day: string; corrections…`

## writingAssistance.transcribeDictationSegment

**Cannot be called from a script (binary).** It takes file bytes (File), and a script can only pass JSON. Write the file on a machine with the write tool, or run a command there.

`args`:

```ts
{
  context: string;
  file: unknown;
}
```

Returns: `{ raw: string; text: string; formatted: boolean; }`

## writingAssistance.updateSettings

`args`:

```ts
{
  dailyCorrectionLimit?: number;
  dailyDictationMinutes?: number;
  dictationFormatting?: boolean;
  mode?: "developer" | "literal-code" | "natural" | "polished" | "prompt" | "verbatim";
  typingCorrection?: "automatic" | "off" | "suggest";
}
```

Returns: `{ settings: { mode: "prompt" | "natural" | "developer" | "verbatim" | "polished" | "literal-code"; typingCorrection: "automatic" | "off" | "suggest"; dictationFormatting: boolean; vocabulary: string[]; dailyCorrectionLimit: number; dailyDictationMinutes: number; }; usage: { day: string; corrections…`

## writingAssistance.view

`args` (optional):

```ts
{
}
```

Returns: `{ settings: { mode: "prompt" | "natural" | "developer" | "verbatim" | "polished" | "literal-code"; typingCorrection: "automatic" | "off" | "suggest"; dictationFormatting: boolean; vocabulary: string[]; dailyCorrectionLimit: number; dailyDictationMinutes: number; }; usage: { day: string; corrections…`

## Types named above

### WritingAssistanceCorrectArgs

```ts
{
  complete: boolean;
  context: string;
  target: string;
}
```

### WritingAssistanceDictationSegmentArgs

```ts
{
  context: string;
  file: unknown;
}
```

### WritingAssistanceEditVocabularyArgs

```ts
{
  add: string[];
  ifMissing: "fail" | "ignore";
  remove: string[];
}
```

### WritingAssistanceUpdateSettingsArgs

```ts
{
  dailyCorrectionLimit?: number;
  dailyDictationMinutes?: number;
  dictationFormatting?: boolean;
  mode?: "developer" | "literal-code" | "natural" | "polished" | "prompt" | "verbatim";
  typingCorrection?: "automatic" | "off" | "suggest";
}
```

### WritingAssistanceViewArgs

```ts
{
}
```
