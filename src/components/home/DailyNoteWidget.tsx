"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type {
  EditorState,
  LexicalEditor,
  SerializedEditorState,
} from "lexical";
import { $getRoot } from "lexical";
import { AlertCircle, AlignLeft, BookOpen, Columns2, Plus, Sun } from "lucide-react";

import {
  getOrCreateTodayNoteAction,
  type AgendaLineResult,
} from "@/app/app/actions";
import { Editor } from "@/components/editor/Editor";
import {
  $isLinkedNoteCardNode,
  LinkedNoteCard,
} from "@/components/editor/nodes/LinkedNoteCardNode";
import { $createTimedParagraphNode } from "@/components/editor/nodes/TimedParagraphNode";
import { NoteTaskContext } from "@/components/editor/nodes/TaskNode";
import { DailyStack } from "@/components/home/DailyStack";
import { DailyCarryoverCard } from "@/components/home/DailyCarryoverCard";
import { DayPager } from "@/components/home/DayPager";
import { DayTimelineButton } from "@/components/home/DayTimeline";
import {
  SaveFailureBanner,
  SaveStatusChip,
} from "@/components/notes/SaveStatus";
import { VoiceCaptureButton } from "@/components/voice/VoiceCapture";
import { addDays, formatLongDate, localDateString } from "@/lib/dates";
import type { CachedDay, DailyNote } from "@/lib/hooks/use-daily-note-window";
import { useNoteAutosave } from "@/lib/hooks/use-note-autosave";
import {
  clearUnsavedStash,
  formatStashAge,
  readUnsavedStash,
  type UnsavedStash,
} from "@/lib/unsaved-content";

/** Same key DailyPlanCard writes on Dismiss — literal in both files (no
 * shared constants module for a single string). */
const PLAN_DISMISSED_KEY = "daily-plan-dismissed";

/**
 * Embedded mode's header goes away, but its tools (save chip, view toggles,
 * voice, timeline, add block) still need a home — they portal into an element
 * with this id that the agenda's Notes label row renders. The label row is in
 * the DOM before this widget mounts (it's an earlier sibling), so the host is
 * always there by the time the effect looks for it.
 */
export const NOTES_TOOLS_HOST_ID = "agenda-notes-tools";

/**
 * The home's centerpiece: the daily note as a live timeline document. The note
 * itself is NOT fetched here — the home owns a prefetched window of days (see
 * `useDailyNoteWindow`) and hands the right one down, which is what makes
 * flipping days instant instead of a load. Today's note is get-or-created by
 * that window; every other day is read without creating a row, with a "start a
 * note for this day" affordance when absent. The editor runs in
 * `variant="daily"` — timed blocks, gutter labels, linked-note cards.
 *
 * Two shapes: the original full-height page (own header with the date and
 * pager, the card stack above the editor, the document scrolling inside a
 * fixed pane) and `embedded` — the agenda home's Notes margin under the
 * day's lines, where the day header above owns the date, the rail owns the
 * card stack, the tools portal into the Notes label row, and the document
 * grows with its content inside the page that scrolls around it.
 */

/**
 * The pager, centered on the header bar itself rather than packed against the
 * date. Absolute + translate, not a flex spacer: the bar's two ends are a date
 * of varying length on the left and a variable set of tools on the right, so
 * any in-flow centering would drift with them. This centers on the PANEL,
 * which is what "middle of the bar" means to the eye.
 *
 * pointer-events are handed back to the buttons only, so the transparent band
 * across the bar never eats a click meant for the header underneath.
 */
function CenteredPager({
  dateStr,
  onGo,
}: {
  dateStr: string;
  onGo: (target: string) => void;
}) {
  return (
    <div className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
      <div className="pointer-events-auto">
        <DayPager dateStr={dateStr} onGo={onGo} />
      </div>
    </div>
  );
}

const DAILY_CONTENT_CLASS =
  "editor-content daily-gutter mx-auto min-h-full w-full max-w-[48.125rem] px-4 pb-24 pt-3 text-base leading-[1.75] text-ink-300 outline-none max-md:[&_.timed-block[data-time-visible='1']::before]:hidden md:pb-16 md:pl-[4.125rem] md:pr-7 md:pt-5 md:text-[0.90625rem] 2xl:max-w-[56rem]";

/* The Notes margin under the agenda's lines: same timeline surface, but it
   grows with what's written (the page around it scrolls) and runs the full
   width of the open day rather than centering in a reading column, so the
   gutter labels line up with the lines' label column above. */
const MARGIN_CONTENT_CLASS =
  "editor-content daily-gutter min-h-[14rem] w-full px-4 pb-10 pt-2 text-base leading-[1.75] text-ink-300 outline-none max-md:[&_.timed-block[data-time-visible='1']::before]:hidden md:pb-8 md:pl-[4.125rem] md:pr-7 md:pt-3 md:text-[0.90625rem]";

/* The facing page: same document surface, dimmer and without the timeline
   gutter — it's a page you read, so it shouldn't compete with the one you're
   writing on. */
const FACING_CONTENT_CLASS =
  "editor-content mx-auto min-h-full w-full max-w-[36rem] px-5 pb-10 pt-4 text-[0.84375rem] leading-[1.7] text-ink-500 outline-none";

export function DailyNoteWidget({
  dateStr,
  isToday,
  note,
  prevNote,
  onGo,
  onNoteCreated,
  onSnapshot,
  onInvalidate,
  editorRef,
  onLinkedCountChange,
  embedded = false,
  onPlanEligibleChange,
  lines,
}: {
  /** Viewed local day; null while the client date is still resolving. */
  dateStr: string | null;
  isToday: boolean;
  /** The day's note from the home's window: undefined = still loading. */
  note: CachedDay;
  /** The previous day's note, for the book view's facing page. */
  prevNote: CachedDay;
  /** Flip to another day (no navigation — the home moves its own state). */
  onGo: (target: string) => void;
  /** A note was created for an empty day; fold it into the window's cache. */
  onNoteCreated: (dateStr: string, note: DailyNote) => void;
  /** Hand the live document back to the cache when flipping off this day. */
  onSnapshot: (dateStr: string, content: SerializedEditorState | null) => void;
  /** Drop a day from the cache when its document couldn't be captured. */
  onInvalidate: (dateStr: string) => void;
  editorRef: React.MutableRefObject<LexicalEditor | null>;
  /** Reports the number of linked-note cards in the doc (drives widgets). */
  onLinkedCountChange?: (count: number) => void;
  /**
   * The agenda's Notes margin: no header bar (the day header above owns the
   * date; the tools portal into NOTES_TOOLS_HOST_ID), no card stack (the rail
   * mounts it), and the document grows with its content inside the page that
   * scrolls around it.
   */
  embedded?: boolean;
  /** Embedded only: today + empty note + not dismissed today — the rail's
   * DailyStack mounts the morning plan card off this. */
  onPlanEligibleChange?: (eligible: boolean) => void;
  /**
   * The agenda's pinned lines, printed into an empty day's note as section
   * headings (AgendaSectionsPlugin). Today and future days only — a past
   * day is a record and gets nothing printed on it after the fact.
   */
  lines?: AgendaLineResult[];
}) {
  const [creating, setCreating] = useState(false);

  const createForDay = () => {
    if (!dateStr || creating) return;
    setCreating(true);
    getOrCreateTodayNoteAction(dateStr)
      .then((n) => onNoteCreated(dateStr, n))
      .catch((err) => console.error("[daily] create failed:", err))
      .finally(() => setCreating(false));
  };

  if (embedded) {
    if (!dateStr || note === undefined) {
      return (
        <div className="flex flex-col gap-3 px-4 py-4 md:pl-[4.125rem] md:pr-7">
          {Array.from({ length: 3 }).map((_, i) => (
            <div
              key={i}
              className="h-3 animate-pulse rounded bg-white/6"
              style={{ width: `${80 - i * 14}%` }}
            />
          ))}
        </div>
      );
    }
    if (note === null) {
      const future = dateStr > localDateString();
      return (
        <div className="flex flex-wrap items-center gap-3 px-4 py-4 md:pl-[4.125rem] md:pr-7">
          <p className="text-[0.78125rem] text-ink-600">
            {future ? "Nothing written here yet." : "Nothing was written."}
          </p>
          <button
            type="button"
            onClick={createForDay}
            disabled={creating}
            className="rounded-lg bg-sage/16 px-3 py-1.5 text-[0.71875rem] font-medium text-sage hover:bg-sage/24 disabled:opacity-60"
          >
            {creating
              ? "Creating…"
              : future
                ? "Start this day's note"
                : "Write a note for this day"}
          </button>
        </div>
      );
    }
    return (
      <DailyEditor
        key={note.id}
        note={note}
        prevNote={prevNote}
        dateStr={dateStr}
        isToday={isToday}
        onGo={onGo}
        onSnapshot={onSnapshot}
        onInvalidate={onInvalidate}
        editorRef={editorRef}
        onLinkedCountChange={onLinkedCountChange}
        embedded
        onPlanEligibleChange={onPlanEligibleChange}
        lines={lines}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {!dateStr || note === undefined ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {/* max-md:hidden (here and on the real header): on phone the page
              header above the widget owns the date (design Turn 17a). */}
          <div className="flex flex-none items-center gap-2.5 border-b border-white/7 px-4 py-3 max-md:hidden">
            <div className="h-3.5 w-3.5 animate-pulse rounded bg-white/8" />
            <div className="h-3.5 w-28 animate-pulse rounded bg-white/8" />
          </div>
          <div className="mx-auto flex w-full max-w-[48.125rem] flex-1 flex-col gap-3 px-4 pt-3 md:pl-[4.125rem] md:pr-7 md:pt-5 2xl:max-w-[56rem]">
            {Array.from({ length: 5 }).map((_, i) => (
              <div
                key={i}
                className="h-3 animate-pulse rounded bg-white/6"
                style={{ width: `${85 - i * 12}%` }}
              />
            ))}
          </div>
        </div>
      ) : note === null ? (
        <>
          {/* A blank day still gets the page header. Without it the pager
              would vanish exactly on the days you're most likely to be
              flipping past, leaving the browser back button as the only way
              out of an empty day. */}
          <div className="relative flex flex-none items-center gap-2.5 border-b border-white/7 px-4 py-3 max-md:hidden">
            <Sun className="h-3.5 w-3.5 text-ink-700" />
            <span className="text-sm font-semibold text-ink-300">
              {formatLongDate(dateStr)}
            </span>
            <CenteredPager dateStr={dateStr} onGo={onGo} />
          </div>
          {/* No note for the day — the card stack (week review on past
              Sundays) still gets its say above the empty state. isToday is
              forced false: without a loaded note there is no editor to
              scaffold into, matching the old cards' mount conditions. */}
          <div className="hidden md:contents">
            <DailyStack
              dateStr={dateStr}
              isToday={false}
              noteId={null}
              editorRef={editorRef}
              planEligible={false}
            />
          </div>
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <Sun className="h-8 w-8 text-ink-700" />
          <p className="text-sm text-ink-500">
            {dateStr > localDateString()
              ? `Nothing here yet for ${formatLongDate(dateStr)}.`
              : `Nothing was written on ${formatLongDate(dateStr)}.`}
          </p>
          <button
            type="button"
            onClick={createForDay}
            disabled={creating}
            className="rounded-lg bg-sage/16 px-3 py-1.5 text-[0.78125rem] font-medium text-sage hover:bg-sage/24 disabled:opacity-60"
          >
            {creating
              ? "Creating…"
              : dateStr > localDateString()
                ? "Start this day's note"
                : "Create a note for this day"}
          </button>
          </div>
        </>
      ) : (
        <DailyEditor
          key={note.id}
          note={note}
          prevNote={prevNote}
          dateStr={dateStr}
          isToday={isToday}
          onGo={onGo}
          onSnapshot={onSnapshot}
          onInvalidate={onInvalidate}
          editorRef={editorRef}
          onLinkedCountChange={onLinkedCountChange}
        />
      )}
    </div>
  );
}

/**
 * Scans the live doc once per change: counts block-level linked-note cards
 * (header badge) and whether the doc has any real content (task rows, linked
 * cards, or non-empty text) — the latter piggybacks on this existing scan to
 * permanently hide the morning plan card once the user starts writing.
 */
function scanDoc(state: EditorState): {
  linkedIds: string[];
  hasContent: boolean;
} {
  return state.read(() => {
    const linkedIds: string[] = [];
    let hasContent = false;
    for (const child of $getRoot().getChildren()) {
      const type = child.getType();
      // A printed agenda section is structure, not something the user wrote.
      if (type === "agenda-section") continue;
      if ($isLinkedNoteCardNode(child) && child.__noteId) {
        linkedIds.push(child.__noteId);
      }
      if (type === "task" || type === "linked-note-card") {
        hasContent = true;
      } else if (child.getTextContent().trim().length > 0) {
        hasContent = true;
      }
    }
    return { linkedIds, hasContent };
  });
}

type ContentNode = {
  type?: string;
  text?: string;
  noteId?: string;
  children?: ContentNode[];
};

/** Linked-note ids from a serialized doc — seeds the split pane on mount
 * (the live scan only runs on edits, which left the pane empty after a
 * remount until the first keystroke). */
function collectLinkedIds(content: SerializedEditorState | null): string[] {
  const root = content?.root as ContentNode | undefined;
  const children = Array.isArray(root?.children) ? root.children : [];
  return children
    .filter(
      (c) => c.type === "linked-note-card" && typeof c.noteId === "string",
    )
    .map((c) => c.noteId as string);
}

function nodeHasContent(node: ContentNode): boolean {
  // Printed section headings (the agenda's lines) don't count as writing.
  if (node.type === "agenda-section") return false;
  if (node.type === "task" || node.type === "linked-note-card") return true;
  if (typeof node.text === "string" && node.text.trim().length > 0) return true;
  return Array.isArray(node.children) && node.children.some(nodeHasContent);
}

/**
 * True when the loaded daily note has nothing meaningful yet — gates whether
 * the morning plan proposal card (DailyPlanCard) is offered at all.
 */
function isDailyNoteEmpty(content: SerializedEditorState | null): boolean {
  const root = content?.root as ContentNode | undefined;
  const children = root?.children;
  if (!Array.isArray(children) || children.length === 0) return true;
  return !children.some(nodeHasContent);
}

const DAILY_VIEW_KEY = "daily-view";

type DailyView = "write" | "split" | "book";

function DailyEditor({
  note,
  prevNote,
  dateStr,
  isToday,
  onGo,
  onSnapshot,
  onInvalidate,
  editorRef,
  onLinkedCountChange,
  embedded = false,
  onPlanEligibleChange,
  lines,
}: {
  note: DailyNote;
  prevNote: CachedDay;
  dateStr: string;
  isToday: boolean;
  onGo: (target: string) => void;
  onSnapshot: (dateStr: string, content: SerializedEditorState | null) => void;
  onInvalidate: (dateStr: string) => void;
  editorRef: React.MutableRefObject<LexicalEditor | null>;
  onLinkedCountChange?: (count: number) => void;
  embedded?: boolean;
  onPlanEligibleChange?: (eligible: boolean) => void;
  lines?: AgendaLineResult[];
}) {
  // Sections get printed on today's and future pages only; the past is a
  // record, and a heading stamped onto last Tuesday would be a fabrication.
  const printLines =
    lines && lines.length > 0 && dateStr >= localDateString() ? lines : null;
  // Embedded: the Notes label row (an earlier sibling in the agenda) hosts
  // the tool cluster; looked up once per mounted note.
  const [toolsHost, setToolsHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!embedded) return;
    setToolsHost(document.getElementById(NOTES_TOOLS_HOST_ID));
  }, [embedded]);

  const { status, initialStateJSON, onEditorChange } = useNoteAutosave(
    note.id,
    note.content,
    note.contentRevision,
  );

  // Same recovery as NoteEditor: useNoteAutosave writes a stash as soon as
  // the jot is dirty, but DailyEditor never read it. A reload of /app then
  // hydrated from the last acknowledged server copy and the keystrokes that
  // only existed in the stash were gone. Never auto-apply — the copy on
  // screen may be newer (IndexedDB snapshot / a save that landed after the
  // stash was written).
  const [stash, setStash] = useState<UnsavedStash | null>(null);
  useEffect(() => {
    setStash(readUnsavedStash(note.id));
  }, [note.id]);

  const discardStash = () => {
    clearUnsavedStash(note.id);
    setStash(null);
  };

  const restoreStash = () => {
    const editor = editorRef.current;
    if (!editor || !stash) return;
    try {
      editor.setEditorState(editor.parseEditorState(stash.content));
    } catch (err) {
      console.error("[daily] failed to restore unsaved changes:", err);
    }
    setStash(null);
  };

  // Hand the document back to the day window as this editor goes away — which
  // is exactly when the user flips to another day. One serialization per flip,
  // not per keystroke. If the editor never registered, invalidate instead so
  // the day is refetched rather than served stale.
  useEffect(() => {
    const editor = editorRef.current;
    return () => {
      if (editor) onSnapshot(dateStr, editor.getEditorState().toJSON());
      else onInvalidate(dateStr);
    };
  }, [dateStr, editorRef, onSnapshot, onInvalidate]);
  const [linkedIds, setLinkedIds] = useState<string[]>(() =>
    collectLinkedIds(note.content),
  );
  const linkedCount = linkedIds.length;
  useEffect(() => {
    onLinkedCountChange?.(linkedCount);
  }, [linkedCount, onLinkedCountChange]);

  // "write" = full-width jot; "split" = jot text | the doc's linked-note
  // cards, pulled out so the writing stays clean; "book" = yesterday's page
  // facing today's. Sticky via localStorage.
  const [view, setView] = useState<DailyView>("write");
  useEffect(() => {
    try {
      const saved = localStorage.getItem(DAILY_VIEW_KEY);
      if (saved === "split" || saved === "book") setView(saved);
    } catch {
      // localStorage unavailable — default stands.
    }
  }, []);
  const switchView = (next: DailyView) => {
    setView(next);
    try {
      localStorage.setItem(DAILY_VIEW_KEY, next);
    } catch {
      // best-effort persistence only
    }
  };

  // The morning plan card only ever appears for today's initially-empty note,
  // and only until dismissed/inserted/typed-over — derived once per note.
  const [showPlanCard, setShowPlanCard] = useState(false);
  useEffect(() => {
    if (!isToday || !isDailyNoteEmpty(note.content)) return;
    try {
      if (localStorage.getItem(PLAN_DISMISSED_KEY) === dateStr) return;
    } catch {
      // localStorage unavailable — fall through and show the card anyway.
    }
    setShowPlanCard(true);
    // note.content only changes when `note` (and thus the `key`-forced
    // remount) does, so this runs once per mounted note.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isToday, dateStr]);

  // Embedded: the plan card lives in the rail, so its eligibility is reported
  // up rather than consumed here — and withdrawn when this editor goes away
  // (a flip to another day must not leave yesterday's offer standing).
  useEffect(() => {
    if (!embedded) return;
    onPlanEligibleChange?.(showPlanCard);
  }, [embedded, showPlanCard, onPlanEligibleChange]);
  useEffect(() => {
    if (!embedded) return;
    return () => onPlanEligibleChange?.(false);
  }, [embedded, onPlanEligibleChange]);

  const handleChange = (state: EditorState) => {
    onEditorChange(state);
    const { linkedIds: ids, hasContent } = scanDoc(state);
    setLinkedIds((prev) => {
      if (prev.length !== ids.length || prev.some((v, i) => v !== ids[i])) {
        return ids;
      }
      return prev;
    });
    if (hasContent) setShowPlanCard(false);
  };

  const appendBlock = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.update(() => {
      const block = $createTimedParagraphNode();
      $getRoot().append(block);
      block.select();
    });
    editor.focus();
  };

  const noteTaskCtx = useMemo(() => ({ noteId: note.id }), [note.id]);
  const prevDateStr = addDays(dateStr, -1);

  // The tool cluster is one element whether it sits in this widget's own
  // header or portals into the agenda's Notes label row.
  const tools = (
    <div className="flex items-center gap-2">
          <SaveStatusChip status={status} compact />
          <div className="hidden items-center gap-0.5 rounded-md bg-white/5 p-0.5 md:flex">
              <button
                type="button"
                aria-label="Jot only"
                aria-pressed={view === "write"}
                onClick={() => switchView("write")}
                className={`flex h-[1.125rem] w-[1.125rem] items-center justify-center rounded ${
                  view === "write" ? "bg-white/10 text-ink-200" : "text-ink-600 hover:text-ink-400"
                }`}
              >
                <AlignLeft className="h-3 w-3" />
              </button>
              <button
                type="button"
                aria-label="Split: jot and linked notes"
                aria-pressed={view === "split"}
                onClick={() => switchView("split")}
                className={`flex h-[1.125rem] w-[1.125rem] items-center justify-center rounded ${
                  view === "split" ? "bg-white/10 text-ink-200" : "text-ink-600 hover:text-ink-400"
                }`}
              >
                <Columns2 className="h-3 w-3" />
              </button>
              {/* lg-only: the spread needs room for two columns of prose, and
                  below that the facing page would squeeze the jot rather than
                  accompany it. */}
              <button
                type="button"
                aria-label="Book: yesterday facing today"
                aria-pressed={view === "book"}
                onClick={() => switchView("book")}
                className={`hidden h-[1.125rem] w-[1.125rem] items-center justify-center rounded lg:flex ${
                  view === "book" ? "bg-white/10 text-ink-200" : "text-ink-600 hover:text-ink-400"
                }`}
              >
                <BookOpen className="h-3 w-3" />
              </button>
            </div>
          {isToday && (
            <VoiceCaptureButton
              noteId={note.id}
              editorRef={editorRef}
              dateStr={dateStr}
            />
          )}
          {isToday && <DayTimelineButton dateStr={dateStr} />}
          <button
            type="button"
            onClick={appendBlock}
            aria-label="Add a block"
            className="flex h-[1.375rem] w-[1.375rem] items-center justify-center rounded-md bg-white/6 hover:bg-white/10"
          >
            <Plus className="h-3 w-3 text-ink-400" />
          </button>
    </div>
  );

  return (
    <>
      {embedded ? (
        // Embedded: no header of its own. The tools ride along in the agenda's
        // Notes label row; hidden on phone exactly as the header was.
        toolsHost &&
        createPortal(<div className="hidden md:contents">{tools}</div>, toolsHost)
      ) : (
        <div className="relative flex flex-none items-center gap-2.5 border-b border-white/7 px-4 py-3 max-md:hidden">
          <Sun className="h-3.5 w-3.5 text-sage" />
          <span className="text-sm font-semibold text-ink-100">
            {formatLongDate(dateStr)}
          </span>
          <CenteredPager dateStr={dateStr} onGo={onGo} />
          <span className="text-[0.71875rem] text-ink-600">
            daily note
            {linkedCount > 0 &&
              ` · ${linkedCount} linked note${linkedCount === 1 ? "" : "s"}`}
          </span>
          <div className="ml-auto flex items-center">{tools}</div>
        </div>
      )}

      {/* Outside the header on purpose: the header is desktop-only, and a jot
          that isn't saving is exactly the thing a phone must not hide. */}
      <SaveFailureBanner status={status} />
      {stash && (
        <div className="flex flex-none items-center gap-2 border-b border-amber-500/25 bg-amber-500/8 px-4 py-2">
          <AlertCircle className="h-3.5 w-3.5 flex-none text-amber-400" />
          <span className="min-w-0 flex-1 text-[0.75rem] text-ink-300">
            Unsaved changes from {formatStashAge(stash.at)} didn&rsquo;t reach
            the server.
          </span>
          <button
            type="button"
            onClick={restoreStash}
            className="flex-none rounded-md bg-amber-500/20 px-2 py-1 text-[0.6875rem] font-medium text-amber-200 hover:bg-amber-500/30"
          >
            Restore them
          </button>
          <button
            type="button"
            onClick={discardStash}
            className="flex-none rounded-md px-2 py-1 text-[0.6875rem] font-medium text-ink-400 hover:bg-white/6 hover:text-ink-200"
          >
            Discard
          </button>
        </div>
      )}

      {/* The standalone page gives desktop reminders to DailyStack. The new
          agenda embeds the note without that stack, so its note margin owns
          the reminder at every size. */}
      {isToday && (note.carriedBulletCount ?? 0) > 0 && (
        <div className={`px-3 pt-3 ${embedded ? "" : "md:hidden"}`}>
          <DailyCarryoverCard
            dateStr={dateStr}
            count={note.carriedBulletCount ?? 0}
          />
        </div>
      )}

      {/* One-card interruption budget: DailyStack owns which of meeting /
          plan / week review / habits gets the single full slot; the rest
          collapse into its digest chip row. */}
      {/* Phone Today is the note itself. Meeting/plan/review/habit cards live
          behind the supporting day dock there instead of taking height from
          the writing surface. Desktop keeps the established interruption
          stack unchanged. Embedded (the agenda): the rail mounts the stack
          elsewhere, so the note itself shows the carry reminder above. */}
      {!embedded && (
        <div className="hidden md:contents">
          <DailyStack
            dateStr={dateStr}
            isToday={isToday}
            noteId={note.id}
            editorRef={editorRef}
            carriedBulletCount={note.carriedBulletCount ?? 0}
            planEligible={showPlanCard}
            onPlanInserted={() => setShowPlanCard(false)}
          />
        </div>
      )}

      <div
        className={
          embedded ? "flex min-w-0" : "flex min-h-[8rem] min-w-0 flex-1"
        }
      >
        {/* Facing page: the day before, read-only, to the LEFT of today — the
            spread you get when a planner falls open. It renders from the same
            prefetched window the pager flips through, so opening the book
            costs no fetch. Read-only by design: two live editors on one screen
            means two autosaves and two carets, and the left page is there to
            be referred to, not written in. Its header flips the whole spread
            back a day, which is how you page deeper into the past. */}
        {view === "book" && (
          <aside className="hidden min-h-0 w-[42%] max-w-[30rem] flex-none flex-col border-r border-white/7 bg-black/12 lg:flex">
            <button
              type="button"
              onClick={() => onGo(prevDateStr)}
              title={`Go to ${formatLongDate(prevDateStr)}`}
              className="flex flex-none items-center gap-2 border-b border-white/6 px-4 py-2 text-left hover:bg-white/4"
            >
              <span className="text-[0.71875rem] font-medium text-ink-400">
                {formatLongDate(prevDateStr)}
              </span>
              <span className="text-[0.625rem] uppercase tracking-[0.08em] text-ink-700">
                facing page
              </span>
            </button>
            {prevNote === undefined ? (
              <div className="flex flex-1 flex-col gap-3 p-5">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div
                    key={i}
                    className="h-3 animate-pulse rounded bg-white/6"
                    style={{ width: `${80 - i * 14}%` }}
                  />
                ))}
              </div>
            ) : prevNote === null ? (
              <p className="flex flex-1 items-center justify-center p-6 text-center text-[0.71875rem] text-ink-700">
                Nothing was written on {formatLongDate(prevDateStr)}.
              </p>
            ) : (
              <Editor
                key={prevNote.id}
                variant="daily"
                readOnly
                initialStateJSON={
                  prevNote.content ? JSON.stringify(prevNote.content) : null
                }
                contentClassName={FACING_CONTENT_CLASS}
                noteId={prevNote.id}
                noteTitle={prevNote.title}
              />
            )}
          </aside>
        )}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <NoteTaskContext.Provider value={noteTaskCtx}>
            <Editor
              variant="daily"
              splitLinks={view === "split"}
              initialStateJSON={initialStateJSON}
              onChange={handleChange}
              contentClassName={
                embedded ? MARGIN_CONTENT_CLASS : DAILY_CONTENT_CLASS
              }
              growWithContent={embedded}
              agendaLines={printLines}
              editorRef={editorRef}
              mobileToolbar
              // Recorded on the anchor any inserted card leaves on its target,
              // so that note can say which day's jot the writing came from.
              noteId={note.id}
              noteTitle={note.title}
              dailyDateStr={dateStr}
              acceptExternalAppend
            />
          </NoteTaskContext.Provider>
        </div>
        {view === "split" && (
          <aside className="hidden min-h-0 w-[45%] max-w-[26rem] flex-col gap-3 overflow-y-auto border-l border-white/7 p-3 md:flex">
            <p className="flex-none text-[0.625rem] font-medium uppercase tracking-[0.08em] text-ink-600">
              Linked notes in this jot
            </p>
            {linkedIds.length === 0 ? (
              <p className="text-[0.71875rem] leading-relaxed text-ink-600">
                Link a note with [[ in the jot — it moves over here, editable
                in place, so your writing stays clean.
              </p>
            ) : (
              linkedIds.map((id) => (
                <LinkedNoteCard key={id} noteId={id} title="" />
              ))
            )}
          </aside>
        )}
      </div>
    </>
  );
}
