import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { isNonImeKey } from "@bb/shared-ui/lib/ime-keyboard";
import type { ComposerDraftSource } from "@/components/plugin/plugin-composer-host";

const subscribeToNothing = () => () => {};

export function PendingComposerSubmission({
  children,
  text: staticText,
  draft,
  resetKey,
  loading,
  disabled,
  failed,
  isSubmitting,
  pendingUploads,
  disabledReason,
  onSubmit,
}: {
  children: (onBlockedSubmit: () => void) => ReactNode;
  text?: string;
  draft?: ComposerDraftSource;
  resetKey?: string | number;
  loading: boolean;
  disabled: boolean;
  failed: boolean;
  isSubmitting: boolean;
  pendingUploads: boolean;
  disabledReason?: string;
  onSubmit: () => void | Promise<void>;
}) {
  const submitted = useRef<PendingIntent | null>(null);
  const cancelled = useRef<PendingIntent | null>(null);
  const [pending, setPending] = useState<PendingIntent | null>(null);
  const liveDraft = draft !== undefined && pending !== null ? draft : undefined;
  const readLiveText = () => liveDraft?.getCurrent().text ?? "";
  const liveText = useSyncExternalStore(
    liveDraft?.subscribeDraft ?? subscribeToNothing,
    readLiveText,
    readLiveText,
  );
  const text = draft === undefined ? (staticText ?? "") : liveText;
  const readText = () => draft?.getCurrent().text ?? staticText ?? "";
  const cancel = () => {
    if (pending !== null) cancelled.current = pending;
    setPending(null);
  };
  useEffect(() => {
    if (pending === null) return;
    if (pending.text !== text || pending.resetKey !== resetKey || failed) {
      cancelled.current = pending;
      queueMicrotask(() =>
        setPending((current) => (current === pending ? null : current)),
      );
      return;
    }
    if (loading || disabled || isSubmitting || pendingUploads) return;
    if (submitted.current === pending || cancelled.current === pending) return;
    submitted.current = pending;
    void Promise.resolve()
      .then(onSubmit)
      .catch(() => {})
      .finally(() =>
        setPending((current) => (current === pending ? null : current)),
      );
  }, [
    text,
    resetKey,
    loading,
    disabled,
    failed,
    isSubmitting,
    pendingUploads,
    onSubmit,
    pending,
  ]);
  return (
    <div
      className="w-full"
      onKeyDownCapture={(event) => {
        if (isNonImeKey(event, "Escape")) cancel();
      }}
    >
      {children(() => {
        if (!loading || failed || isSubmitting) return;
        const currentText = readText();
        if (!currentText.trim()) return;
        setPending({ text: currentText, resetKey });
      })}
      {pending !== null &&
        pending.text === text &&
        pending.resetKey === resetKey &&
        loading &&
        !failed && (
          <p role="status" className="px-3.5 pt-1 text-xs text-muted-foreground">
            {disabledReason ?? "Loading model and options."} Your message will
            send when ready. Edit it or press Escape to cancel.
          </p>
        )}
    </div>
  );
}

type PendingIntent = {
  text: string;
  resetKey?: string | number;
};
