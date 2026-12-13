"use server";

import { randomUUID } from "node:crypto";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { SerializedEditorState, SerializedLexicalNode } from "lexical";

import {
  appendCardAnchor,
  cardAnchorSectionBlocks,
  pruneEmptyCardAnchor,
} from "@/lib/card-anchors";
import {
  isValidTagName,
  normalizeTagName,
  parseHashtags,
} from "@/lib/hashtags";
import { isSubjectColor } from "@/lib/subjects";
import { parseImportantMark } from "@/lib/importance";
import { parseRecurrenceInput, type RecurrenceSpec } from "@/lib/recurrence";
import {
  AUTH_FAILURE,
  CONTENT_CONFLICT_FAILURE,
  MISSING_NOTE_FAILURE,
  serverSaveFailure,
  type SaveFailure,
} from "@/lib/save-failure";
import * as bubblesRepo from "@/server/bubbles";
// The QUICK-ADD event repo (server/events.ts), not the read-only ICS reader in
// server/calendar.ts — same split /app/calendar's actions make.
import * as eventsRepo from "@/server/events";
import * as noteLogsRepo from "@/server/note-logs";
import { isCarryTargetDate } from "@/lib/daily-bullets";
import { getDailyNoteWithCarry } from "@/server/daily-bullets";
import {
  appendBlocksToNoteContent,
  saveCardSection,
  saveNoteContent,
} from "@/server/note-content";
import * as notesRepo from "@/server/notes";
import * as recurringRepo from "@/server/recurring";
import * as tagsRepo from "@/server/tags";
import * as tasksRepo from "@/server/tasks";

import { requireOwnerId } from "./owner";

/**
 * Create a note and jump into it (the redirect happens server-side).
 * `title` is optional so existing no-arg callers keep working; the typeof
 * guard also protects against a <form action> binding passing FormData.
 */
export async function createNoteAction(title?: string): Promise<void> {
  const ownerId = await requireOwnerId();
  const safeTitle =
    (typeof title === "string" ? title.trim().slice(0, 300) : "") || "Untitled";
  const note = await notesRepo.createNote({ ownerId, title: safeTitle });
  revalidatePath("/app", "layout");
  redirect(`/app/notes/${note.id}`);
}

/**
 * Create a note WITHOUT navigating — the `[[…]]` create-as-you-link flow and
 * the rail's mini note composer. The caller decides what to do with the id.
 * `content` (optional, backward compatible) seeds the body: the composer
 * edits a LOCAL Lexical instance before any note row exists, so its state is
 * persisted here via the same path as autosave (plain-text mirror plus
 * task/note-link reconciliation) before the dock window loads the note.
 */
export async function quickCreateNoteAction(
  title?: string,
  content?: SerializedEditorState,
): Promise<{ id: string; title: string }> {
  const ownerId = await requireOwnerId();
  const safeTitle =
    (typeof title === "string" ? title.trim().slice(0, 300) : "") || "Untitled";
  const note = await notesRepo.createNote({ ownerId, title: safeTitle });
  if (typeof content === "object" && content !== null) {
    const saved = await saveNoteContentAction(note.id, content);
    // The row exists but its body didn't land — the composer's text is the
    // only copy, so fail loudly rather than hand back an empty note.
    if (!saved.ok) throw new Error(saved.failure.message);
  }
  revalidatePath("/app", "layout");
  return { id: note.id, title: note.title };
}

// ---------------------------------------------------------------------------
// Global search (⌘K palette)
// ---------------------------------------------------------------------------

/** Plain-serializable note hit for the command palette. */
export type SearchNoteResult = {
  id: string;
  title: string;
  bubbleId: string | null;
  /** YYYY-MM-DD when the note is a daily jot, else null. */
  dailyDate: string | null;
  /** ISO timestamp (results are already sorted by this, newest first). */
  updatedAt: string;
};

/** Plain-serializable bubble hit for the command palette. */
export type SearchBubbleResult = {
  id: string;
  title: string;
  emoji: string | null;
  parentId: string | null;
};

const SEARCH_QUERY_MAX_LENGTH = 100;

/** Title search across live notes and bubbles for the ⌘K palette. */
export async function searchAction(query: string): Promise<{
  notes: SearchNoteResult[];
  bubbles: SearchBubbleResult[];
}> {
  const ownerId = await requireOwnerId();
  const q = (typeof query === "string" ? query : "")
    .trim()
    .slice(0, SEARCH_QUERY_MAX_LENGTH);
  if (q.length < 1) return { notes: [], bubbles: [] };

  const [noteRows, bubbleRows] = await Promise.all([
    notesRepo.searchNotes(ownerId, q),
    bubblesRepo.searchBubbles(ownerId, q),
  ]);

  return {
    notes: noteRows.map((n) => ({
      id: n.id,
      title: n.title,
      bubbleId: n.bubbleId,
      dailyDate: n.dailyDate ? n.dailyDate.toISOString().slice(0, 10) : null,
      updatedAt: n.updatedAt.toISOString(),
    })),
    bubbles: bubbleRows.map((b) => ({
      id: b.id,
      title: b.title,
      emoji: b.emoji,
      parentId: b.parentId,
    })),
  };
}

/**
 * Get-or-create the daily jot for a LOCAL date (YYYY-MM-DD, supplied by the
 * client — the server can't know the user's timezone). Returns just what the
 * editor needs.
 *
 * Morning carry-forward copies yesterday's open bullets into *today* once.
 * Pass the client's live `todayStr` whenever `dateStr` might be another day
 * (the empty-day "start a note" button). Carrying into tomorrow unique-claims
 * that jot early and skips the real morning snapshot; carrying into a past
 * day silently fills a blank historical note with another day's lists.
 */
const DAILY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export async function getOrCreateTodayNoteAction(
  dateStr: string,
  todayStr?: string,
): Promise<{
  id: string;
  title: string;
  content: SerializedEditorState | null;
  contentRevision: number;
  carriedBulletCount: number;
}> {
  const ownerId = await requireOwnerId();
  if (!isCarryTargetDate(dateStr, todayStr)) {
    const note = await notesRepo.getOrCreateDailyNote(ownerId, dateStr);
    return {
      id: note.id,
      title: note.title,
      content: (note.content as SerializedEditorState | null) ?? null,
      contentRevision: note.contentRevision,
      carriedBulletCount: 0,
    };
  }
  const { note, carriedBulletCount } = await getDailyNoteWithCarry(
    ownerId,
    dateStr,
  );
  // No revalidate: the daily editor is mounted when this runs, and refreshing
  // the layout mid-edit risks remounting it. Lists that show dailies read
  // fresh data on their own navigations.
  return {
    id: note.id,
    title: note.title,
    content: (note.content as SerializedEditorState | null) ?? null,
    contentRevision: note.contentRevision,
    carriedBulletCount,
  };
}

/** The daily note for a date WITHOUT creating it (viewing past days). */
export async function getDailyNoteAction(dateStr: string): Promise<{
  id: string;
  title: string;
  content: SerializedEditorState | null;
  contentRevision: number;
  carriedBulletCount: number;
} | null> {
  const ownerId = await requireOwnerId();
  const note = await notesRepo.getDailyNote(ownerId, dateStr);
  if (!note) return null;
  return {
    id: note.id,
    title: note.title,
    content: (note.content as SerializedEditorState | null) ?? null,
    contentRevision: note.contentRevision,
    carriedBulletCount: 0,
  };
}

export type DailyNoteWindowResult = Array<{
  date: string;
  note: {
    id: string;
    title: string;
    content: SerializedEditorState | null;
    contentRevision: number;
    carriedBulletCount: number;
  };
}>;

/** One owner-authenticated read for a daily-note window. Missing neighbors are
 * represented client-side as null; only the real `todayStr` may be created,
 * and only when it falls inside this window. */
export async function getDailyNoteWindowAction(
  startStr: string,
  endStr: string,
  todayStr: string,
): Promise<DailyNoteWindowResult> {
  if (
    !DAILY_DATE_RE.test(startStr) ||
    !DAILY_DATE_RE.test(endStr) ||
    !DAILY_DATE_RE.test(todayStr) ||
    endStr < startStr
  ) {
    throw new Error("Invalid daily-note window");
  }
  const ownerId = await requireOwnerId();
  // The active day can arrive through the window request before the focused
  // request. Ensure its carry-forward is complete before reading the range so
  // the two responses cannot disagree about today's leading bullets.
  const ensuredToday =
    todayStr >= startStr && todayStr <= endStr
      ? await getDailyNoteWithCarry(ownerId, todayStr)
      : null;
  const rows = await notesRepo.listDailyNotesBetween(ownerId, startStr, endStr);
  const byDate = new Map(
    rows.flatMap((row) =>
      row.dailyDate
        ? [[row.dailyDate.toISOString().slice(0, 10), row] as const]
        : [],
    ),
  );

  if (todayStr >= startStr && todayStr <= endStr && !byDate.has(todayStr)) {
    const today = await notesRepo.getOrCreateDailyNote(ownerId, todayStr);
    byDate.set(todayStr, today);
  }

  return [...byDate]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, note]) => ({
      date,
      note: {
        id: note.id,
        title: note.title,
        content: (note.content as SerializedEditorState | null) ?? null,
        contentRevision: note.contentRevision,
        carriedBulletCount:
          date === todayStr ? (ensuredToday?.carriedBulletCount ?? 0) : 0,
      },
    }));
}

/** Days in [startStr, endStr] that have a daily note (mini calendar). */
export async function listDailyNoteDatesAction(
  startStr: string,
  endStr: string,
): Promise<{ id: string; title: string; date: string }[]> {
  const ownerId = await requireOwnerId();
  return notesRepo.listDailyNoteDatesBetween(ownerId, startStr, endStr);
}

export type DaySummaryResult = {
  notesEdited: number;
  linksCreated: number;
  tasksDone: number;
  firstLine: string | null;
};

/**
 * Aggregates for the "Yesterday" widget. The client supplies its local date
 * string plus the day's absolute instant bounds (completedAt/updatedAt are
 * real instants; only the client knows its timezone).
 */
export async function getDaySummaryAction(
  dateStr: string,
  startIso: string,
  endIso: string,
): Promise<DaySummaryResult> {
  const ownerId = await requireOwnerId();
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error("Invalid day bounds");
  }
  const [noteSide, tasksDone] = await Promise.all([
    notesRepo.getDaySummary(ownerId, dateStr, start, end),
    tasksRepo.listTasksCompletedBetween(ownerId, start, end),
  ]);
  return { ...noteSide, tasksDone: tasksDone.length };
}

// ---------------------------------------------------------------------------
// Note previews / quick view / linked today (the daily note's card system)
// ---------------------------------------------------------------------------

export type NotePreviewResult = {
  id: string;
  title: string;
  content: SerializedEditorState | null;
  contentRevision: number;
  bubbleId: string | null;
  bubbleTitle: string | null;
  bubbleColor: string | null;
  updatedAt: string;
};

/** Batched previews for linked-note cards (ids deduped, capped at 20). */
export async function getNotePreviewsAction(
  ids: string[],
): Promise<NotePreviewResult[]> {
  const ownerId = await requireOwnerId();
  const unique = [...new Set(ids)].slice(0, 20);
  const rows = await notesRepo.getNotePreviews(ownerId, unique);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    content: (r.content as SerializedEditorState | null) ?? null,
    contentRevision: r.contentRevision,
    bubbleId: r.bubbleId,
    bubbleTitle: r.bubbleTitle,
    bubbleColor: r.bubbleColor,
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** Plain-serializable id → current-title pair for the link-title refresh. */
export type NoteTitleResult = { id: string; title: string };

/**
 * Current titles for a set of note ids — refreshes the cached title snapshots
 * on [[note-link]] chips / linked-note cards when an editor opens (ids deduped,
 * capped at 200 since they come from client content). No revalidate: read-only.
 */
export async function getNoteTitlesAction(
  ids: string[],
): Promise<NoteTitleResult[]> {
  const ownerId = await requireOwnerId();
  const unique = [
    ...new Set(
      (Array.isArray(ids) ? ids : []).filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      ),
    ),
  ].slice(0, 200);
  return notesRepo.getNoteTitles(ownerId, unique);
}

export type NoteDetailResult = {
  id: string;
  title: string;
  content: SerializedEditorState | null;
  contentRevision: number;
  bubbleId: string | null;
  bubbleTitle: string | null;
  bubbleColor: string | null;
  createdAt: string;
  updatedAt: string;
};

/** One live note with its bubble breadcrumb, for the quick-view overlay. */
export async function getNoteAction(
  id: string,
): Promise<NoteDetailResult | null> {
  const ownerId = await requireOwnerId();
  const note = await notesRepo.getNote(ownerId, id);
  if (!note || note.deletedAt) return null;
  // Dock/quick-view opens count for "Recently opened" too.
  await notesRepo.touchNoteOpened(ownerId, id).catch((err) => {
    console.error("[app] failed to stamp note open:", err);
  });
  let bubbleTitle: string | null = null;
  let bubbleColor: string | null = null;
  if (note.bubbleId) {
    const bubble = await bubblesRepo.getBubble(ownerId, note.bubbleId);
    bubbleTitle = bubble?.title ?? null;
    bubbleColor = bubble?.color ?? null;
  }
  return {
    id: note.id,
    title: note.title,
    content: (note.content as SerializedEditorState | null) ?? null,
    contentRevision: note.contentRevision,
    bubbleId: note.bubbleId,
    bubbleTitle,
    bubbleColor,
    createdAt: note.createdAt.toISOString(),
    updatedAt: note.updatedAt.toISOString(),
  };
}

export type LinkedTodayEntry = {
  id: string;
  title: string;
  updatedAt: string;
  bubbleColor: string | null;
};

/**
 * The "Linked today" widget: notes today's daily note links to, plus notes
 * edited within the client's local-day bounds that aren't linked yet.
 */
export async function getLinkedTodayAction(
  dailyNoteId: string,
  startIso: string,
  endIso: string,
): Promise<{ linked: LinkedTodayEntry[]; editedElsewhere: LinkedTodayEntry[] }> {
  const ownerId = await requireOwnerId();
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error("Invalid day bounds");
  }
  const { linked, editedElsewhere } = await notesRepo.getLinkedToday(
    ownerId,
    dailyNoteId,
    start,
    end,
  );
  const toEntry = (r: (typeof linked)[number]): LinkedTodayEntry => ({
    id: r.id,
    title: r.title,
    updatedAt: r.updatedAt.toISOString(),
    bubbleColor: r.bubbleColor,
  });
  return {
    linked: linked.map(toEntry),
    editedElsewhere: editedElsewhere.map(toEntry),
  };
}

/**
 * What an autosave reports back. A thrown error would reach the browser as a
 * redacted digest ("An error occurred in the Server Components render"), which
 * is precisely the information the editor needs and cannot invent — so the
 * known failures come back as data, and only genuine bugs throw.
 */
export type NoteSaveResult = { ok: true } | { ok: false; failure: SaveFailure };

/** Autosave: rename. Revalidates so the sidebar title stays in sync. */
export async function renameNoteAction(
  id: string,
  title: string,
): Promise<NoteSaveResult> {
  let ownerId: string;
  try {
    ownerId = await requireOwnerId();
  } catch {
    return { ok: false, failure: AUTH_FAILURE };
  }
  try {
    const note = await notesRepo.updateNoteContent(ownerId, id, {
      title: title.trim() || "Untitled",
    });
    if (!note) return { ok: false, failure: MISSING_NOTE_FAILURE };
  } catch (err) {
    console.error("[notes] rename failed:", err);
    return { ok: false, failure: serverSaveFailure(err) };
  }
  revalidatePath("/app", "layout");
  return { ok: true };
}

/**
 * Autosave: persist Lexical content. No revalidate — content isn't shown in the
 * sidebar, so we avoid re-rendering the tree on every keystroke batch.
 */
export async function saveNoteContentAction(
  id: string,
  content: SerializedEditorState,
): Promise<NoteSaveResult> {
  let ownerId: string;
  try {
    ownerId = await requireOwnerId();
  } catch {
    return { ok: false, failure: AUTH_FAILURE };
  }

  return saveNoteContent(ownerId, id, content);
}

// ---------------------------------------------------------------------------
// Linked-note card anchors
//
// A card in note A owns a SECTION of note B, marked by a `card-anchor` block.
// These three actions are the only writers of that boundary; `src/lib/
// card-anchors.ts` holds the pure reasoning and its header explains the rules.
//
// Every one of them re-reads the target note immediately before writing.
// `neon-http` has no interactive transactions, so each read-modify-write uses
// the note's contentRevision as a compare-and-swap token and retries a fresh
// merge when another writer wins first.
// ---------------------------------------------------------------------------

const CONTENT_WRITE_ATTEMPTS = 3;

/**
 * Put a fresh anchor on the target note and hand back its id for the card to
 * remember. Returns null when the target is gone — the caller then inserts an
 * unscoped card rather than one pointing at a boundary that does not exist.
 */
export async function createCardAnchorAction(
  targetNoteId: string,
  sourceNoteId: string,
  sourceTitle: string,
): Promise<{ anchorId: string } | null> {
  const ownerId = await requireOwnerId();
  const anchorId = randomUUID();
  for (let attempt = 0; attempt < CONTENT_WRITE_ATTEMPTS; attempt += 1) {
    const note = await notesRepo.getNote(ownerId, targetNoteId);
    if (!note || note.deletedAt) return null;

    const next = appendCardAnchor(
      note.content as SerializedEditorState | null,
      { anchorId, sourceNoteId, sourceTitle },
    );
    if (!next) return null;
    const saved = await notesRepo.updateNoteContent(
      ownerId,
      targetNoteId,
      { content: next },
      note.contentRevision,
    );
    if (saved) return { anchorId };
  }
  throw new Error(CONTENT_CONFLICT_FAILURE.message);
}

/** The blocks a card should show: its own section, or null if the anchor is gone. */
export async function getCardSectionAction(
  targetNoteId: string,
  anchorId: string,
): Promise<{ blocks: SerializedLexicalNode[] } | null> {
  const ownerId = await requireOwnerId();
  const note = await notesRepo.getNote(ownerId, targetNoteId);
  if (!note || note.deletedAt) return null;
  const blocks = cardAnchorSectionBlocks(
    note.content as SerializedEditorState | null,
    anchorId,
  );
  return blocks ? { blocks } : null;
}

/**
 * Save what was typed in a card back into its section of the target note.
 *
 * A missing anchor is reported, never forced: if the section was deleted from
 * the target note while the card was open, appending the card's copy would
 * resurrect writing the user had just thrown away.
 */
export async function saveCardSectionAction(
  targetNoteId: string,
  anchorId: string,
  blocks: SerializedLexicalNode[],
): Promise<{ ok: boolean; reason?: "missing-note" | "missing-anchor" }> {
  const ownerId = await requireOwnerId();
  const saved = await saveCardSection(
    ownerId,
    targetNoteId,
    anchorId,
    Array.isArray(blocks) ? blocks : [],
  );
  if (!saved.ok) {
    if (saved.reason) return { ok: false, reason: saved.reason };
    throw new Error(saved.failure.message);
  }
  return { ok: true };
}

/**
 * Remove a card's anchor from the target note when nothing was written under
 * it. Called on card deletion; a section with content is left exactly where it
 * is, since the words belong to the target note now, not to the card.
 */
export async function pruneCardAnchorAction(
  targetNoteId: string,
  anchorId: string,
): Promise<void> {
  const ownerId = await requireOwnerId();
  for (let attempt = 0; attempt < CONTENT_WRITE_ATTEMPTS; attempt += 1) {
    const note = await notesRepo.getNote(ownerId, targetNoteId);
    if (!note || note.deletedAt) return;
    const next = pruneEmptyCardAnchor(
      note.content as SerializedEditorState | null,
      anchorId,
    );
    if (!next) return;
    const saved = await notesRepo.updateNoteContent(
      ownerId,
      targetNoteId,
      { content: next },
      note.contentRevision,
    );
    if (saved) return;
  }
  throw new Error(CONTENT_CONFLICT_FAILURE.message);
}

/**
 * Append cut blocks (already-serialized Lexical nodes) onto another note's
 * content, then reconcile every derived row through the shared content-save
 * path — the server half of SelectionActionsPlugin's move actions. The source note's own
 * removal is a separate client-side edit that autosaves (and reconciles its
 * note_tasks links away) through the normal path; this only has to land the
 * copy. No revalidate: target content isn't shown in the sidebar.
 */
export async function moveBlocksToNoteAction(
  targetNoteId: string,
  blocks: unknown[],
): Promise<void> {
  const ownerId = await requireOwnerId();
  if (!Array.isArray(blocks) || blocks.length === 0) return;
  const saved = await appendBlocksToNoteContent(
    ownerId,
    targetNoteId,
    blocks,
  );
  if (!saved.ok) {
    throw new Error(saved.failure.message);
  }
}

/** Logs written onto this note — the Logs panel. */
export async function listNoteLogsAction(
  noteId: string,
): Promise<NoteLogResult[]> {
  const ownerId = await requireOwnerId();
  const rows = await noteLogsRepo.listLogsForNote(ownerId, noteId);
  return rows.map((r) => ({
    id: r.id,
    heading: r.heading,
    text: r.text,
    createdAt: r.createdAt.toISOString(),
    sourceNoteId: r.sourceNoteId,
    sourceTitle: r.sourceTitle,
    sourceDailyDate: r.sourceDailyDate,
  }));
}

/** Plain-serializable log entry for the Logs panel. */
export type NoteLogResult = {
  id: string;
  heading: string;
  text: string;
  /** ISO timestamp of when the log was written. */
  createdAt: string;
  sourceNoteId: string;
  sourceTitle: string;
  sourceDailyDate: string | null;
};

// ---------------------------------------------------------------------------
// Tasks (first-class rows behind the editor's task nodes)
// ---------------------------------------------------------------------------

const TASK_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Create a task linked to a note. No revalidate: the task node lives in
 * unsaved editor state until the autosave persists it, so there is nothing on
 * the server-rendered side to refresh yet.
 *
 * Returns `dueAt` because the repo may have defaulted it (a task typed into a
 * daily jot is due that jot's day). The node caches the due date for render,
 * so handing it back is what makes the chip appear on the row you just typed
 * instead of only after a reload — and a default the user can't see is a
 * default they can't clear.
 */
export async function createTaskAction(
  noteId: string,
  title: string,
): Promise<{ id: string; dueAt: string | null }> {
  const ownerId = await requireOwnerId();
  const task = await tasksRepo.createTask(
    ownerId,
    noteId,
    typeof title === "string" ? title : "",
  );
  return { id: task.id, dueAt: task.dueAt ? task.dueAt.toISOString() : null };
}

/**
 * Create one task per bullet for SelectionActionsPlugin's "Turn into tasks" —
 * the same tasksRepo.createTask path createTaskAction uses (task row +
 * note_tasks link in one call), just batched. Order matches `titles`, so the
 * caller can zip the results back onto the list items it's replacing.
 */
export async function turnListItemsIntoTasksAction(
  noteId: string,
  titles: string[],
): Promise<{ id: string; title: string }[]> {
  const ownerId = await requireOwnerId();
  const results: { id: string; title: string }[] = [];
  for (const title of titles) {
    const task = await tasksRepo.createTask(
      ownerId,
      noteId,
      typeof title === "string" ? title : "",
    );
    results.push({ id: task.id, title: task.title });
  }
  return results;
}

/**
 * Toggle/rename/set-due deliberately skip revalidatePath — the live editor is
 * the view, and a revalidation would remount it mid-edit.
 */
export async function toggleTaskAction(
  taskId: string,
  completed: boolean,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.toggleTask(ownerId, taskId, completed === true);
}

export async function renameTaskAction(
  taskId: string,
  title: string,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.renameTask(
    ownerId,
    taskId,
    typeof title === "string" ? title : "",
  );
}

/** `dateStr` is YYYY-MM-DD (stored as midnight UTC, like dailyDate) or null to clear. */
export async function setTaskDueAction(
  taskId: string,
  dateStr: string | null,
): Promise<void> {
  const ownerId = await requireOwnerId();
  let dueAt: Date | null = null;
  if (dateStr !== null) {
    if (typeof dateStr !== "string" || !TASK_DATE_RE.test(dateStr)) {
      throw new Error("Invalid due date");
    }
    dueAt = new Date(`${dateStr}T00:00:00.000Z`);
  }
  await tasksRepo.setTaskDue(ownerId, taskId, dueAt);
}

/**
 * Block a task out on its due day: `startMin` minutes from local midnight
 * (0–1439) for `durationMin` minutes (1–1440, null = default length). Null
 * `startMin` clears the block (and its duration). Independent of the
 * reminder — `remind_at_local` is untouched. No revalidate, same as set-due.
 */
export async function setTaskBlockAction(
  id: string,
  startMin: number | null,
  durationMin: number | null,
): Promise<void> {
  const ownerId = await requireOwnerId();
  if (
    startMin !== null &&
    (typeof startMin !== "number" ||
      !Number.isInteger(startMin) ||
      startMin < 0 ||
      startMin > 1439)
  ) {
    throw new Error("Invalid block start");
  }
  if (
    durationMin !== null &&
    (typeof durationMin !== "number" ||
      !Number.isInteger(durationMin) ||
      durationMin < 1 ||
      durationMin > 1440)
  ) {
    throw new Error("Invalid block duration");
  }
  await tasksRepo.setTaskBlock(ownerId, id, startMin, durationMin);
}

/**
 * Set a task's own notes (the Today item panel's Notes box). Whitespace-only
 * clears it. No revalidate, same as rename: the panel writes through its own
 * state while the user types.
 */
export async function setTaskDescriptionAction(
  taskId: string,
  description: string | null,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.updateTask(ownerId, taskId, {
    description: typeof description === "string" ? description : null,
  });
}

/**
 * Hard-delete a task (the Today item panel's Delete). A task that sits in a
 * note is removed from the note on its next open: reconcileNoteTasks drops
 * links whose task no longer exists.
 */
export async function deleteTaskAction(taskId: string): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.deleteTask(ownerId, taskId);
}

/**
 * Flip a task's "important" star. Same no-revalidate rule as the three above:
 * every caller writes through its own state optimistically, and the star is
 * reachable from inside the live editor.
 */
export async function setTaskImportantAction(
  taskId: string,
  important: boolean,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.setTaskImportant(ownerId, taskId, important === true);
}

/**
 * Put an existing task on a note, links table first.
 *
 * Called the instant a task chip is dropped into another editor, ahead of any
 * autosave. Dropping a task moves a node between two documents that save on
 * their own debounces, and if the SOURCE note saved first the task would
 * briefly have no links at all — which is precisely the state
 * `reconcileNoteTasks` reads as "the user deleted this task" before hard
 * deleting it. Writing the destination link up front means that window never
 * exists; the target note's own save then finds the link already there and
 * changes nothing.
 */
export async function linkTaskToNoteAction(
  noteId: string,
  taskId: string,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.linkTaskToNote(ownerId, noteId, taskId);
}

// ---------------------------------------------------------------------------
// Note-task linking (NOTES action) — a task can sit on several notes at once
// (note_tasks, m2m). No revalidate on any of these: they're driven from a
// popover on a task row, which writes through its own local state.
// ---------------------------------------------------------------------------

export type TaskNoteLink = { id: string; title: string };

/** Guard against a caller asking for the whole table in one request. */
const TASK_NOTE_LINKS_MAX_IDS = 200;

/**
 * Every note each task is attached to, most recently updated first, keyed by
 * task id. Batched because the NOTES picker mounts once per task row — see
 * `listNotesForTasks`. A task on no notes is absent from the map.
 */
export async function listNotesForTasksAction(
  taskIds: string[],
): Promise<Record<string, TaskNoteLink[]>> {
  const ownerId = await requireOwnerId();
  const ids = (Array.isArray(taskIds) ? taskIds : [])
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .slice(0, TASK_NOTE_LINKS_MAX_IDS);
  return tasksRepo.listNotesForTasks(ownerId, ids);
}

/**
 * MIRROR: attach an existing task to another note without detaching it from
 * anywhere. The same row now shows (and completes) on both notes.
 */
export async function attachTaskToNoteAction(
  taskId: string,
  noteId: string,
): Promise<void> {
  const ownerId = await requireOwnerId();
  const task = await tasksRepo.getTask(ownerId, taskId);
  if (!task) throw new Error("Task not found");
  await tasksRepo.attachTaskToNote(ownerId, noteId, task.id, task.title);
}

/** Detach a task from one note (`tasks_set_note attached:false`). Never deletes the task. */
export async function detachTaskFromNoteAction(
  taskId: string,
  noteId: string,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.detachTaskFromNote(ownerId, noteId, taskId);
}

/** MOVE: attach to the target note, then detach from the source. One task, one note. */
export async function moveTaskToNoteAction(
  taskId: string,
  fromNoteId: string,
  toNoteId: string,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await tasksRepo.moveTaskToNote(ownerId, taskId, fromNoteId, toNoteId);
}

/**
 * DUPLICATE: a new, independent task (same title/due) attached to the target
 * note. Completing one never affects the other.
 */
export async function duplicateTaskToNoteAction(
  taskId: string,
  toNoteId: string,
): Promise<{ id: string }> {
  const ownerId = await requireOwnerId();
  const copy = await tasksRepo.duplicateTaskToNote(ownerId, taskId, toNoteId);
  return { id: copy.id };
}

/** Title search for the note picker, recents-first when the query is empty. */
export async function searchNotesForTaskPickerAction(
  query: string,
): Promise<TaskNoteLink[]> {
  const ownerId = await requireOwnerId();
  const q = (typeof query === "string" ? query : "")
    .trim()
    .slice(0, SEARCH_QUERY_MAX_LENGTH);
  if (q.length < 1) {
    const recents = await notesRepo.listRecentlyOpenedNotes(ownerId, 8);
    return recents.map((n) => ({ id: n.id, title: n.title }));
  }
  const rows = await notesRepo.searchNotes(ownerId, q);
  return rows.map((n) => ({ id: n.id, title: n.title }));
}

/** Plain-serializable tag chip carried by every task result below. */
export type TagResult = { id: string; name: string; color: string | null };

/**
 * Tags for a page of task rows, in one query. Every list action below runs its
 * rows through this rather than joining tags into each task query — the lists
 * are page-sized, and a second round trip beats four more joins.
 */
async function tagsFor(
  ownerId: string,
  ids: string[],
): Promise<Map<string, TagResult[]>> {
  return tagsRepo.listTagsForTasks(ownerId, ids);
}

/** Plain-serializable due/overdue task for the Today page. */
export type DueTaskResult = {
  id: string;
  title: string;
  /** The task's own notes; null when it has none. */
  description: string | null;
  /** ISO timestamp (midnight UTC of the due day). */
  dueAt: string;
  /** Starred by the user: overdue reads red instead of calm blue. */
  important: boolean;
  /** Parked in Someday: the Today agenda never carries it forward as LATE. */
  someday: boolean;
  /** A note containing the task, if any (first link wins). */
  noteId: string | null;
  /** Reminder wall-clock time "HH:MM" (bell chip), if any. */
  remindAt: string | null;
  /** Block start, minutes from local midnight, on the due day; null = no block. */
  startMin: number | null;
  /** Block length in minutes; null = default length. */
  durationMin: number | null;
  /** Board (bubble) of the containing note, for the board-dot chip. */
  boardTitle: string | null;
  boardColor: string | null;
  /** Recurrence rule behind the task (repeat chip), if any. */
  recurring: RecurrenceSpec | null;
  /** Flat labels on the task (tag chips + the rail's tag filter). */
  tags: TagResult[];
};

function toDueTaskResult(
  t: tasksRepo.OpenTaskRow,
  tags: Map<string, TagResult[]>,
): DueTaskResult {
  return {
    id: t.id,
    title: t.title,
    description: t.description,
    dueAt: t.dueAt.toISOString(),
    important: t.important,
    someday: t.someday,
    noteId: t.noteId,
    remindAt: t.remindAt,
    startMin: t.startMin,
    durationMin: t.durationMin,
    boardTitle: t.boardTitle,
    boardColor: t.boardColor,
    recurring: t.recurring,
    tags: tags.get(t.id) ?? [],
  };
}

/**
 * Incomplete tasks due on or before the viewed local date (YYYY-MM-DD).
 * Materializes due recurring occurrences first, so a rule's task exists the
 * moment any due-list consumer looks at the day.
 *
 * `todayStr` (the client's REAL today) caps materialization: when viewing a
 * FUTURE day the ceiling must stay at today, or the materializer would jump
 * the recurrence cursor ahead and skip the occurrences in between. Listing
 * still uses the viewed `dateStr`. Omitted → ceiling is `dateStr` (today/past
 * callers, unchanged).
 */
export async function listTasksDueAction(
  dateStr: string,
  todayStr?: string,
): Promise<DueTaskResult[]> {
  const ownerId = await requireOwnerId();
  const ceiling =
    typeof todayStr === "string" && TASK_DATE_RE.test(todayStr) && todayStr < dateStr
      ? todayStr
      : dateStr;
  await recurringRepo.materializeDueOccurrences(ownerId, ceiling);
  const rows = await tasksRepo.listTasksDue(ownerId, dateStr);
  const tags = await tagsFor(ownerId, rows.map((r) => r.id));
  return rows.map((r) => toDueTaskResult(r, tags));
}

/** Critical Tasks-page payload: one auth pass, three parallel list reads, and
 * one shared tag lookup for every returned row. Recurring rules, the complete
 * tag catalog, and the collapsed Recently Added lens load separately. */
export type TasksPageDataResult = {
  due: DueTaskResult[];
  upcoming: DueTaskResult[];
  unscheduled: UnscheduledTaskResult[];
};

export async function getTasksPageDataAction(
  dateStr: string,
): Promise<TasksPageDataResult> {
  const ownerId = await requireOwnerId();
  await recurringRepo.materializeDueOccurrences(ownerId, dateStr);

  const [dueRows, upcomingRows, unscheduledRows] = await Promise.all([
    tasksRepo.listTasksDue(ownerId, dateStr),
    tasksRepo.listTasksUpcoming(ownerId, dateStr),
    tasksRepo.listTasksUnscheduled(ownerId),
  ]);
  const ids = [
    ...new Set([
      ...dueRows.map((row) => row.id),
      ...upcomingRows.map((row) => row.id),
      ...unscheduledRows.map((row) => row.id),
    ]),
  ];
  const taskTags = await tagsFor(ownerId, ids);

  return {
    due: dueRows.map((row) => toDueTaskResult(row, taskTags)),
    upcoming: upcomingRows.map((row) => toDueTaskResult(row, taskTags)),
    unscheduled: unscheduledRows.map((task) => ({
      id: task.id,
      title: task.title,
      createdAt: task.createdAt.toISOString(),
      important: task.important,
      noteId: task.noteId,
      noteTitle: task.noteTitle,
      boardTitle: task.boardTitle,
      boardColor: task.boardColor,
      tags: taskTags.get(task.id) ?? [],
    })),
  };
}

export interface RangeTaskResult {
  id: string;
  title: string;
  /** YYYY-MM-DD of the due day (dueAt is stored as that day's midnight UTC). */
  due: string;
  completed: boolean;
  /** "HH:MM" reminder wall-clock time, if set (display chip only). */
  remindAt: string | null;
  /** Block start on the due day, minutes from local midnight; null = no block. */
  startMin: number | null;
  /** Block length in minutes; null = the default length. */
  durationMin: number | null;
}

/** Tasks (open + done) due inside the inclusive range — the calendar month feed. */
export async function listTasksForRangeAction(
  startStr: string,
  endStr: string,
): Promise<RangeTaskResult[]> {
  const ownerId = await requireOwnerId();
  const rows = await tasksRepo.listTasksInRange(ownerId, startStr, endStr);
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    due: r.dueAt.toISOString().slice(0, 10),
    completed: r.completedAt !== null,
    remindAt: r.remindAt,
    startMin: r.startMin,
    durationMin: r.durationMin,
  }));
}

/** Days (YYYY-MM-DD) with open tasks due in the inclusive range — calendar dots. */
export async function listTaskDueDatesAction(
  startStr: string,
  endStr: string,
): Promise<string[]> {
  const ownerId = await requireOwnerId();
  return tasksRepo.listTaskDueDates(ownerId, startStr, endStr);
}

/** Incomplete tasks due strictly after the client's local date, soonest first. */
export async function listTasksUpcomingAction(
  dateStr: string,
): Promise<DueTaskResult[]> {
  const ownerId = await requireOwnerId();
  const rows = await tasksRepo.listTasksUpcoming(ownerId, dateStr);
  const tags = await tagsFor(ownerId, rows.map((r) => r.id));
  return rows.map((r) => toDueTaskResult(r, tags));
}

/** Plain-serializable undated open task for the "Unscheduled" section. */
export type UnscheduledTaskResult = {
  id: string;
  title: string;
  /** ISO creation timestamp (list is newest first). */
  createdAt: string;
  /** Starred by the user (no due date, so no overdue color yet). */
  important: boolean;
  /** A live note containing the task, if any (first link wins). */
  noteId: string | null;
  noteTitle: string | null;
  /** Board (bubble) of the containing note, for the board-dot chip. */
  boardTitle: string | null;
  boardColor: string | null;
  /** Flat labels on the task (tag chips + the rail's tag filter). */
  tags: TagResult[];
};

/** Open tasks with no due date, newest first — the Tasks page's Unscheduled section. */
export async function listTasksUnscheduledAction(): Promise<
  UnscheduledTaskResult[]
> {
  const ownerId = await requireOwnerId();
  const rows = await tasksRepo.listTasksUnscheduled(ownerId);
  const tags = await tagsFor(ownerId, rows.map((r) => r.id));
  return rows.map((t) => ({
    id: t.id,
    title: t.title,
    createdAt: t.createdAt.toISOString(),
    important: t.important,
    noteId: t.noteId,
    noteTitle: t.noteTitle,
    boardTitle: t.boardTitle,
    boardColor: t.boardColor,
    tags: tags.get(t.id) ?? [],
  }));
}

/** Plain-serializable open task for the "Recently added" section. */
export type RecentTaskResult = {
  id: string;
  title: string;
  /** ISO creation timestamp (list is newest first). */
  createdAt: string;
  /** YYYY-MM-DD due day, or null for tasks captured without a date. */
  due: string | null;
  /** Starred by the user: overdue reads red instead of calm blue. */
  important: boolean;
  /** A live note containing the task, if any (first link wins). */
  noteId: string | null;
  noteTitle: string | null;
  /** Board (bubble) of the containing note, for the board-dot chip. */
  boardTitle: string | null;
  boardColor: string | null;
  /** Flat labels on the task (tag chips + the rail's tag filter). */
  tags: TagResult[];
};

/** Open tasks by capture time, newest first — the Tasks page's Recently added lens. */
export async function listTasksRecentlyAddedAction(
  limit = 25,
): Promise<RecentTaskResult[]> {
  const ownerId = await requireOwnerId();
  const rows = await tasksRepo.listTasksRecentlyAdded(
    ownerId,
    Math.min(100, Math.max(1, Math.trunc(limit))),
  );
  const tags = await tagsFor(ownerId, rows.map((r) => r.id));
  return rows.map((t) => ({
    id: t.id,
    title: t.title,
    createdAt: t.createdAt.toISOString(),
    due: t.dueAt ? t.dueAt.toISOString().slice(0, 10) : null,
    important: t.important,
    noteId: t.noteId,
    noteTitle: t.noteTitle,
    boardTitle: t.boardTitle,
    boardColor: t.boardColor,
    tags: tags.get(t.id) ?? [],
  }));
}

/**
 * Create a note-less task due on the client's local date (task dock input).
 * Any `#tags` typed into the title are parsed out, found-or-created, and
 * linked — so "call the dentist #health" captures the label in one keystroke
 * run. A lone `!` does the same for the important star. The returned
 * `title`/`tags`/`important` are what the caller should render; they differ
 * from what was typed whenever a marker was parsed off.
 */
export async function createStandaloneTaskAction(
  title: string,
  dateStr: string | null,
): Promise<{
  id: string;
  title: string;
  tags: TagResult[];
  important: boolean;
}> {
  const ownerId = await requireOwnerId();
  let dueAt: Date | null = null;
  if (dateStr !== null) {
    if (typeof dateStr !== "string" || !TASK_DATE_RE.test(dateStr)) {
      throw new Error("Invalid due date");
    }
    dueAt = new Date(`${dateStr}T00:00:00.000Z`);
  }
  const raw = typeof title === "string" ? title : "";
  const marked = parseImportantMark(raw);
  const parsed = parseHashtags(marked.title);
  // "#health" or a bare "!" is a marker with no task — keep the raw text as
  // the title rather than creating an "Untitled task" the user can't recognize.
  const task = await tasksRepo.createStandaloneTask(
    ownerId,
    parsed.title || raw,
    dueAt,
    marked.important,
  );

  let tags: TagResult[] = [];
  if (parsed.tags.length > 0) {
    // Tagging failing must not lose the task the user just typed.
    try {
      const resolved = await tagsRepo.resolveTagsByName(ownerId, parsed.tags);
      tags = await tagsRepo.addTaskTags(
        ownerId,
        task.id,
        resolved.map((t) => t.id),
      );
    } catch (err) {
      console.error("[tasks] tagging on create failed:", err);
    }
  }
  return { id: task.id, title: task.title, tags, important: task.important };
}

// ---------------------------------------------------------------------------
// Tags — flat labels on tasks (ROADMAP item 4). Notes are not tagged yet.
// ---------------------------------------------------------------------------

/** A tag plus how many of the owner's OPEN tasks carry it, and whether it is
 * pinned as an agenda line (with its position). */
export type TagWithCountResult = TagResult & {
  taskCount: number;
  pinned: boolean;
  sortOrder: number;
};

/** Every tag the owner has, alphabetical — the picker's and rail's source. */
export async function listTagsAction(): Promise<TagWithCountResult[]> {
  const ownerId = await requireOwnerId();
  return tagsRepo.listTags(ownerId);
}

/** Find-or-create by name — the picker's "create #foo" row. */
export async function createTagAction(name: string): Promise<TagResult | null> {
  const ownerId = await requireOwnerId();
  const [tag] = await tagsRepo.resolveTagsByName(
    ownerId,
    typeof name === "string" ? [name] : [],
  );
  return tag ?? null;
}

/**
 * Find-or-create a subject (a tag) with a color — the Today item panel's
 * "+ New subject". Names follow the hashtag rules (lowercase, dashes); the
 * color is one of SUBJECT_COLORS and recolors an existing tag of that name.
 */
export async function createSubjectAction(
  name: string,
  color: string,
): Promise<TagResult | null> {
  const ownerId = await requireOwnerId();
  const normalized = normalizeTagName(typeof name === "string" ? name : "");
  if (!isValidTagName(normalized)) return null;
  const safeColor = isSubjectColor(color) ? color : null;
  return tagsRepo.createTag(ownerId, normalized, safeColor);
}

/** Replace a task's tags wholesale — what the row picker saves. */
export async function setTaskTagsAction(
  taskId: string,
  tagIds: string[],
): Promise<TagResult[]> {
  const ownerId = await requireOwnerId();
  return tagsRepo.setTaskTags(
    ownerId,
    taskId,
    Array.isArray(tagIds) ? tagIds.filter((t) => typeof t === "string") : [],
  );
}

/** Rename a tag everywhere it's used. Null when it isn't the owner's. */
export async function renameTagAction(
  tagId: string,
  name: string,
): Promise<TagResult | null> {
  const ownerId = await requireOwnerId();
  return tagsRepo.renameTag(ownerId, tagId, name);
}

/** Delete a tag; it drops off every task carrying it. */
export async function deleteTagAction(tagId: string): Promise<void> {
  const ownerId = await requireOwnerId();
  await tagsRepo.deleteTag(ownerId, tagId);
}

/** Plain-serializable completed task for the dock's Done section. */
export type DoneTaskResult = { id: string; title: string };

/** Tasks completed within the client's local day [startIso, endIso). */
export async function listTasksDoneAction(
  startIso: string,
  endIso: string,
): Promise<DoneTaskResult[]> {
  const ownerId = await requireOwnerId();
  const start = new Date(startIso);
  const end = new Date(endIso);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error("Invalid range");
  }
  const rows = await tasksRepo.listTasksCompletedBetween(ownerId, start, end);
  return rows.map((t) => ({ id: t.id, title: t.title }));
}

// ---------------------------------------------------------------------------
// Agenda (the Today page as a paper agenda: a week strip over one expanded day
// whose tasks sit on ruled lines — one line per pinned tag)
// ---------------------------------------------------------------------------

/** A pinned tag, i.e. one ruled line on the agenda. */
export type AgendaLineResult = TagResult & { sortOrder: number };

/** A task on the agenda: a due task plus whether/when it was completed. */
export type AgendaTaskResult = DueTaskResult & {
  /** ISO instant when completed; null while open. */
  completedAt: string | null;
};

/**
 * A task in the Today agenda's Someday group. Someday tasks may be undated,
 * so unlike every other agenda task the due date is optional.
 */
export type SomedayTaskResult = Omit<AgendaTaskResult, "dueAt"> & {
  /** ISO timestamp (midnight UTC of the due day), or null when undated. */
  dueAt: string | null;
};

export type AgendaWeekResult = {
  /** Monday, YYYY-MM-DD. */
  start: string;
  /** Sunday, YYYY-MM-DD. */
  end: string;
  lines: AgendaLineResult[];
  /** Open AND completed tasks due inside [start, end], dueAt ascending. */
  tasks: AgendaTaskResult[];
  /** Open tasks due strictly BEFORE todayStr (carried over), any week, dueAt ascending. */
  carried: AgendaTaskResult[];
  /** Open tasks parked in Someday, dated or not (any week). */
  someday: SomedayTaskResult[];
  /** Quick-add events overlapping [start, end]. */
  events: eventsRepo.UserEvent[];
  /** Days inside the week that have a daily note. */
  noteDates: string[];
};

function toAgendaTaskResult(
  row: tasksRepo.AgendaTaskRow,
  tags: Map<string, TagResult[]>,
): AgendaTaskResult {
  return {
    ...toDueTaskResult(row, tags),
    completedAt: row.completedAt ? row.completedAt.toISOString() : null,
  };
}

/**
 * One round trip for the whole week: flipping weeks is the agenda's main
 * gesture, and five sequential waterfalls would make it feel like a page load.
 * Recurring occurrences materialize up to `todayStr` first — never beyond, or
 * paging forward would advance each rule's cursor and swallow the occurrences
 * in between (same ceiling rule as listTasksDueAction).
 *
 * ICS feed events are deliberately NOT included: the feed is a network hop to
 * someone else's server, and the client fetches it separately through
 * listIcsEventsForRangeAction so a slow calendar can't hold the page hostage.
 */
export async function getAgendaWeekAction(
  startStr: string,
  endStr: string,
  todayStr: string,
): Promise<AgendaWeekResult> {
  const ownerId = await requireOwnerId();
  const dates = [startStr, endStr, todayStr];
  if (!dates.every((d) => typeof d === "string" && TASK_DATE_RE.test(d))) {
    throw new Error("Invalid range");
  }
  const startUtc = Date.parse(`${startStr}T00:00:00.000Z`);
  const endUtc = Date.parse(`${endStr}T00:00:00.000Z`);
  // A week at a time. The cap keeps a hand-rolled call from asking for a year
  // of tasks through the page's own action.
  if (endUtc < startUtc || endUtc - startUtc > 6 * 86400000) {
    throw new Error("Invalid range");
  }

  await recurringRepo.materializeDueOccurrences(ownerId, todayStr);

  const todayMidnightUtc = new Date(`${todayStr}T00:00:00.000Z`);
  const [lines, weekRows, dueRows, somedayRows, events, dailyNotes] =
    await Promise.all([
      tagsRepo.listAgendaLines(ownerId),
      tasksRepo.listAgendaTasksInRange(ownerId, startStr, endStr),
      // Everything open up to and including today; the overdue half is what
      // the "Carried" band shows, and today's own tasks already came back.
      tasksRepo.listTasksDue(ownerId, todayStr),
      tasksRepo.listOpenSomedayTasks(ownerId),
      eventsRepo.listEventsForRange(ownerId, startStr, endStr),
      notesRepo.listDailyNoteDatesBetween(ownerId, startStr, endStr),
    ]);
  // Someday tasks are parked, not late: they stay on the day they were due
  // but never follow the owner forward into today's LATE pile.
  const carriedRows = dueRows.filter(
    (r) => r.dueAt < todayMidnightUtc && !r.someday,
  );

  const tags = await tagsFor(ownerId, [
    ...new Set([
      ...weekRows.map((r) => r.id),
      ...carriedRows.map((r) => r.id),
      ...somedayRows.map((r) => r.id),
    ]),
  ]);

  return {
    start: startStr,
    end: endStr,
    lines,
    tasks: weekRows.map((r) => toAgendaTaskResult(r, tags)),
    // Open by construction (listTasksDue filters completed rows out).
    carried: carriedRows.map((r) =>
      toAgendaTaskResult({ ...r, completedAt: null }, tags),
    ),
    someday: somedayRows.map((r) => ({
      id: r.id,
      title: r.title,
      description: r.description,
      dueAt: r.dueAt ? r.dueAt.toISOString() : null,
      important: r.important,
      someday: true,
      noteId: r.noteId,
      remindAt: r.remindAt,
      startMin: r.startMin,
      durationMin: r.durationMin,
      boardTitle: r.boardTitle,
      boardColor: r.boardColor,
      recurring: r.recurring,
      tags: tags.get(r.id) ?? [],
      completedAt: null,
    })),
    events,
    noteDates: dailyNotes.map((n) => n.date),
  };
}

/**
 * Create a task due on `dateStr` from a line's blank slot. Parses "#tags" and
 * a lone "!" exactly like createStandaloneTaskAction, and additionally links
 * `lineTagId` so the task lands back on the line it was typed into — without
 * it, typing under "Math" would file the task under nothing.
 *
 * Returns the whole row rather than an id: the client renders the new task on
 * the line immediately, and a refetch of the week would be a visible stall on
 * every Enter.
 */
export async function createAgendaTaskAction(
  title: string,
  dateStr: string,
  lineTagId: string | null,
): Promise<AgendaTaskResult> {
  const ownerId = await requireOwnerId();
  if (typeof dateStr !== "string" || !TASK_DATE_RE.test(dateStr)) {
    throw new Error("Invalid due date");
  }
  const dueAt = new Date(`${dateStr}T00:00:00.000Z`);
  const raw = typeof title === "string" ? title : "";
  const marked = parseImportantMark(raw);
  const parsed = parseHashtags(marked.title);
  // "#math" or a bare "!" is a marker with no task — keep the raw text as the
  // title rather than creating an "Untitled task" (same as the task dock).
  const task = await tasksRepo.createStandaloneTask(
    ownerId,
    parsed.title || raw,
    dueAt,
    marked.important,
  );

  let tags: TagResult[] = [];
  try {
    const resolved =
      parsed.tags.length > 0
        ? await tagsRepo.resolveTagsByName(ownerId, parsed.tags)
        : [];
    // The line's tag and any typed ones go on in ONE call, so a task typed as
    // "essay #history" under the History line doesn't get double-tagged.
    const tagIds = [
      ...new Set([
        ...resolved.map((t) => t.id),
        ...(typeof lineTagId === "string" && lineTagId ? [lineTagId] : []),
      ]),
    ];
    if (tagIds.length > 0) {
      tags = await tagsRepo.addTaskTags(ownerId, task.id, tagIds);
    }
  } catch (err) {
    // Tagging failing must not lose the task the user just typed; it lands in
    // the untagged line instead of the one they aimed at.
    console.error("[agenda] tagging on create failed:", err);
  }

  return {
    id: task.id,
    title: task.title,
    description: null,
    dueAt: `${dateStr}T00:00:00.000Z`,
    important: task.important,
    someday: false,
    noteId: null,
    remindAt: null,
    startMin: null,
    durationMin: null,
    boardTitle: null,
    boardColor: null,
    recurring: null,
    tags,
    completedAt: null,
  };
}

/** The owner's ruled lines, in print order. */
export async function listAgendaLinesAction(): Promise<AgendaLineResult[]> {
  const ownerId = await requireOwnerId();
  return tagsRepo.listAgendaLines(ownerId);
}

/**
 * Replace the pinned set and its order wholesale — the lines editor saves the
 * list it shows, so every tag missing from `orderedTagIds` becomes unpinned.
 * Ids the owner doesn't own are ignored.
 */
export async function setAgendaLinesAction(
  orderedTagIds: string[],
): Promise<AgendaLineResult[]> {
  const ownerId = await requireOwnerId();
  const ids = Array.isArray(orderedTagIds)
    ? orderedTagIds.filter((id): id is string => typeof id === "string")
    : [];
  return tagsRepo.setAgendaLines(ownerId, ids);
}

/**
 * Find-or-create the tag by name and append it as the last line. Null when the
 * name is invalid — the caller keeps the text in the input to be fixed rather
 * than seeing an error toast for a typo.
 */
export async function createAgendaLineAction(
  name: string,
): Promise<AgendaLineResult | null> {
  const ownerId = await requireOwnerId();
  let tag: tagsRepo.TagRow;
  try {
    tag = await tagsRepo.createTag(ownerId, typeof name === "string" ? name : "");
  } catch {
    return null;
  }
  const lines = await tagsRepo.appendAgendaLine(ownerId, tag.id);
  return lines.find((l) => l.id === tag.id) ?? null;
}

// ---------------------------------------------------------------------------
// Recurring tasks (rules; occurrences materialize into ordinary tasks)
// ---------------------------------------------------------------------------

/** Plain-serializable recurrence rule for the Tasks page. */
export type RecurringRuleResult = {
  id: string;
  title: string;
  spec: RecurrenceSpec;
  paused: boolean;
  anchorDate: string;
  lastDate: string | null;
  /** Whether this rule is tracked as a habit (design 16b). */
  isHabit: boolean;
  /** false = structured "Recurring task"; true = typed "Rule" (section split). */
  isRule: boolean;
};

function toRuleResult(
  rule: NonNullable<Awaited<ReturnType<typeof recurringRepo.updateRecurringTask>>>,
): RecurringRuleResult {
  return {
    id: rule.id,
    title: rule.title,
    spec: recurringRepo.specOf(rule),
    paused: rule.paused,
    anchorDate: rule.anchorDate,
    lastDate: rule.lastDate,
    isHabit: rule.isHabit,
    isRule: rule.isRule,
  };
}

const TIME_STR_RE = /^\d{2}:\d{2}$/;

/**
 * Validate + normalize a client-supplied recurrence spec for the structured
 * picker. Throws on anything malformed so a bad payload never reaches the DB.
 */
function sanitizeSpec(spec: RecurrenceSpec): RecurrenceSpec {
  const remindAt =
    typeof spec?.remindAt === "string" && TIME_STR_RE.test(spec.remindAt)
      ? spec.remindAt
      : null;
  switch (spec?.freq) {
    case "daily":
      return { freq: "daily", weekday: null, intervalDays: null, monthDay: null, remindAt };
    case "weekly": {
      const wd = Number(spec.weekday);
      if (!Number.isInteger(wd) || wd < 0 || wd > 6) throw new Error("Invalid weekday");
      return { freq: "weekly", weekday: wd, intervalDays: null, monthDay: null, remindAt };
    }
    case "interval": {
      const n = Number(spec.intervalDays);
      if (!Number.isInteger(n) || n < 1 || n > 365) throw new Error("Invalid interval");
      return { freq: "interval", weekday: null, intervalDays: n, monthDay: null, remindAt };
    }
    case "monthly": {
      const md = Number(spec.monthDay);
      if (!Number.isInteger(md) || md < 1 || md > 31) throw new Error("Invalid month day");
      return { freq: "monthly", weekday: null, intervalDays: null, monthDay: md, remindAt };
    }
    default:
      throw new Error("Invalid frequency");
  }
}

export async function listRecurringTasksAction(): Promise<
  RecurringRuleResult[]
> {
  const ownerId = await requireOwnerId();
  const rules = await recurringRepo.listRecurringTasks(ownerId);
  return rules.map(toRuleResult);
}

/**
 * Create a rule from a natural-language phrase ("review inbox every friday
 * 4pm"). `dateStr` is the client's local day — it anchors the schedule.
 * Returns null when the phrase has no recognizable recurrence.
 */
export async function createRecurringTaskAction(
  input: string,
  dateStr: string,
): Promise<RecurringRuleResult | null> {
  const ownerId = await requireOwnerId();
  if (typeof input !== "string" || !TASK_DATE_RE.test(dateStr)) return null;
  const parsed = parseRecurrenceInput(input, dateStr);
  if (!parsed) return null;
  const rule = await recurringRepo.createRecurringTask(
    ownerId,
    parsed.title,
    parsed.spec,
    dateStr,
    true, // typed phrase → lives in the "Rules" section
  );
  return toRuleResult(rule);
}

/**
 * Create a recurring task from the structured schedule picker (frequency +
 * day/interval + optional reminder time). Unlike the NL path this never
 * "fails to parse" — the client already assembled a valid spec.
 */
export async function createRecurringTaskStructuredAction(
  title: string,
  spec: RecurrenceSpec,
  dateStr: string,
): Promise<RecurringRuleResult> {
  const ownerId = await requireOwnerId();
  if (!TASK_DATE_RE.test(dateStr)) throw new Error("Invalid date");
  const cleanTitle = (typeof title === "string" ? title : "").trim().slice(0, 500);
  if (!cleanTitle) throw new Error("Title required");
  const rule = await recurringRepo.createRecurringTask(
    ownerId,
    cleanTitle,
    sanitizeSpec(spec),
    dateStr,
    false, // structured → lives in the "Recurring tasks" section
  );
  return toRuleResult(rule);
}

/** Reschedule a recurring task from the structured picker. */
export async function updateRecurringTaskStructuredAction(
  id: string,
  title: string,
  spec: RecurrenceSpec,
  dateStr: string,
): Promise<RecurringRuleResult | null> {
  const ownerId = await requireOwnerId();
  if (!TASK_DATE_RE.test(dateStr)) throw new Error("Invalid date");
  const cleanTitle = (typeof title === "string" ? title : "").trim().slice(0, 500);
  if (!cleanTitle) throw new Error("Title required");
  const rule = await recurringRepo.updateRecurringTask(
    ownerId,
    id,
    cleanTitle,
    sanitizeSpec(spec),
    dateStr,
  );
  return rule ? toRuleResult(rule) : null;
}

/** Reschedule a rule from a re-edited phrase; null when it doesn't parse. */
export async function updateRecurringTaskAction(
  id: string,
  input: string,
  dateStr: string,
): Promise<RecurringRuleResult | null> {
  const ownerId = await requireOwnerId();
  if (typeof input !== "string" || !TASK_DATE_RE.test(dateStr)) return null;
  const parsed = parseRecurrenceInput(input, dateStr);
  if (!parsed) return null;
  const rule = await recurringRepo.updateRecurringTask(
    ownerId,
    id,
    parsed.title,
    parsed.spec,
    dateStr,
  );
  return rule ? toRuleResult(rule) : null;
}

export async function setRecurringPausedAction(
  id: string,
  paused: boolean,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await recurringRepo.setRecurringPaused(ownerId, id, paused === true);
}

export async function deleteRecurringTaskAction(id: string): Promise<void> {
  const ownerId = await requireOwnerId();
  await recurringRepo.deleteRecurringTask(ownerId, id);
}

// ---------------------------------------------------------------------------
// Folders (bubbles with isFolder — THE folder system; see ROADMAP.md)
// ---------------------------------------------------------------------------

/** Plain-serializable folder bubble for the editor's "move to folder" menu. */
export type FolderBubbleResult = {
  id: string;
  title: string;
  emoji: string | null;
};

/** Folder bubbles (isFolder), ordered by title. */
export async function listFolderBubblesAction(): Promise<FolderBubbleResult[]> {
  const ownerId = await requireOwnerId();
  const rows = await bubblesRepo.listFolderBubbles(ownerId);
  return rows.map((b) => ({ id: b.id, title: b.title, emoji: b.emoji }));
}

/**
 * Move a note into a bubble folder, or out to the standalone list (null).
 * Revalidates the layout so the sidebar (folders + notes list) updates.
 */
export async function moveNoteToBubbleAction(
  noteId: string,
  bubbleId: string | null,
): Promise<void> {
  const ownerId = await requireOwnerId();
  await notesRepo.moveNoteToBubble(ownerId, noteId, bubbleId);
  revalidatePath("/app", "layout");
}

/**
 * Soft-delete (move to Trash). No redirect here — callers decide where to go
 * (the full-page note view navigates to /app/notes; dock windows and quick
 * view just close themselves).
 */
export async function trashNoteAction(id: string): Promise<void> {
  const ownerId = await requireOwnerId();
  await notesRepo.trashNote(ownerId, id);
  revalidatePath("/app", "layout");
}

/**
 * Duplicate a live note: new row, "<title> (copy)" title, same bubble/content,
 * but never a `dailyDate` (unique per day) and with the source's note_tasks
 * links replicated so shared tasks still appear in both notes.
 */
export async function duplicateNoteAction(id: string): Promise<{ id: string }> {
  const ownerId = await requireOwnerId();
  const note = await notesRepo.duplicateNote(ownerId, id);
  if (!note) throw new Error("Note not found");
  revalidatePath("/app", "layout");
  return { id: note.id };
}

/** Restore a note from the Trash (a daily-date collision restores it as a regular note). */
export async function restoreNoteAction(id: string): Promise<void> {
  const ownerId = await requireOwnerId();
  await notesRepo.restoreNote(ownerId, id);
  revalidatePath("/app", "layout");
  revalidatePath("/app/trash");
}

/**
 * Permanently delete every trashed note (the Trash page's "Empty trash"
 * action, behind an inline confirm in the UI). Returns the count removed so
 * the confirm copy can read back "Deleted N notes" if the caller wants it.
 */
export async function emptyTrashAction(): Promise<{ count: number }> {
  const ownerId = await requireOwnerId();
  const count = await notesRepo.purgeAllTrashedNotes(ownerId);
  revalidatePath("/app", "layout");
  revalidatePath("/app/trash");
  return { count };
}
