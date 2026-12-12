"use client";

import { useEffect, useState } from "react";
import { Check, ListChecks, Strikethrough } from "lucide-react";

const DISMISSED_KEY = "daily-bullet-review-dismissed";

/** A quiet morning handoff for bullets carried into today's note. */
export function DailyCarryoverCard({
  dateStr,
  count,
  collapsed = false,
  onStatusChange,
}: {
  dateStr: string;
  count: number;
  collapsed?: boolean;
  onStatusChange?: (available: boolean | null, count?: number) => void;
}) {
  // Unknown until localStorage has been read. Reporting "available" before
  // that would briefly steal the desktop stack's full-card slot from the next
  // card when today's reminder was already dismissed.
  const [hidden, setHidden] = useState<boolean | null>(null);

  useEffect(() => {
    try {
      setHidden(localStorage.getItem(DISMISSED_KEY) === dateStr);
    } catch {
      // The reminder is best-effort; the bullets themselves are persisted.
      setHidden(false);
    }
  }, [dateStr]);

  const available = hidden === null ? null : !hidden && count > 0;
  useEffect(() => {
    onStatusChange?.(available, count);
  }, [available, count, onStatusChange]);

  if (collapsed || hidden !== false || count === 0) return null;

  const dismiss = () => {
    setHidden(true);
    try {
      localStorage.setItem(DISMISSED_KEY, dateStr);
    } catch {
      // Best-effort dismissal only.
    }
  };

  return (
    <div className="overflow-hidden rounded-2xl border border-sage/24 bg-sage/5">
      <div className="flex items-center gap-2 border-b border-sage/12 px-4 py-3">
        <ListChecks className="h-3.5 w-3.5 flex-none text-sage" />
        <span className="text-[0.8125rem] font-semibold text-ink-100">
          Review carried bullets
        </span>
        <span className="text-[0.6875rem] text-ink-600">
          {count} from yesterday at the top of today&rsquo;s note
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-[0.71875rem] text-ink-400">
        <span className="inline-flex items-center gap-1.5">
          <ListChecks className="h-3 w-3 text-sage" />
          Turn into a task
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Check className="h-3 w-3 text-ink-500" />
          Keep as a bullet
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Strikethrough className="h-3 w-3 text-ink-500" />
          Cross it off
        </span>
      </div>
      <div className="flex items-center gap-2 border-t border-sage/12 px-4 py-2.5">
        <span className="text-[0.65625rem] text-ink-600">
          Click a bullet marker for actions, or use ⌘E / ⌘↵.
        </span>
        <button
          type="button"
          onClick={dismiss}
          className="ml-auto flex-none rounded-lg px-3 py-1.5 text-[0.6875rem] font-medium text-ink-400 hover:bg-white/5 hover:text-ink-200"
        >
          Hide reminder
        </button>
      </div>
    </div>
  );
}
