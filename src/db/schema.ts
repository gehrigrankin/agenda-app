import { relations, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

/**
 * Schema for the notes / agenda app.
 *
 * Design notes:
 * - `ownerId` everywhere is an opaque owner string. We do not store a local
 *   users table. Signed-in owners are Clerk user ids ("user_xxx") and Clerk is
 *   the source of truth for their identity; signed-out guests own a
 *   "guest_<uuid>" id held in a cookie (see `guestSessions` and
 *   `src/lib/guest.ts`). Nothing below this line needs to tell them apart.
 * - `tasks` are FIRST-CLASS entities, never embedded in note content. A task
 *   links to notes via `note_tasks`, so the SAME task can appear in multiple
 *   notes and share one completion state. (Full multi-note sync is a later
 *   phase, but the data model supports it now.)
 * - `tags` are a self-referential hierarchy that doubles as the folder tree.
 * - Soft-delete via `deletedAt` powers Trash.
 */

export const priorityEnum = pgEnum("priority", [
  "none",
  "low",
  "medium",
  "high",
]);

export const attachmentKindEnum = pgEnum("attachment_kind", ["image", "file"]);

export const recurrenceFreqEnum = pgEnum("recurrence_freq", [
  "daily",
  "weekly",
  "interval",
  "monthly",
]);

// How a calendar event repeats (src/lib/event-repeat.ts). Occurrences are
// computed on read, never stored.
export const eventRepeatEnum = pgEnum("event_repeat", [
  "daily",
  "weekdays",
  "weekly",
  "biweekly",
  "monthly",
  "yearly",
]);

export const threadStatusEnum = pgEnum("thread_status", [
  "active",
  "promoted",
  "dismissed",
]);

// Direction of a person commitment (design 15a): something you owe them vs.
// something they owe you.
export const commitmentDirectionEnum = pgEnum("commitment_direction", [
  "you_owe",
  "they_owe",
]);

// Gardener suggestion kinds (design 15c).
export const gardenerKindEnum = pgEnum("gardener_kind", [
  "merge_duplicate",
  "archive_board",
  "link_notes",
]);

export const gardenerStatusEnum = pgEnum("gardener_status", [
  "open",
  "accepted",
  "dismissed",
]);

// Capture-inbox item source + lifecycle (design 16c).
export const captureSourceEnum = pgEnum("capture_source", [
  "email",
  "link",
  "photo",
  "text",
  // An unsaved voice memo handed to the Inbox (Notes Sidebars design §5f).
  "voice",
]);

export const captureStatusEnum = pgEnum("capture_status", [
  "new",
  "filed",
  "dismissed",
]);

// ---------------------------------------------------------------------------
// notes
// ---------------------------------------------------------------------------
export const notes = pgTable(
  "notes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull().default("Untitled"),
    // Serialized Lexical editor state (editor.getEditorState().toJSON()).
    content: jsonb("content"),
    // Monotonic compare-and-swap token for content writers. Metadata edits do
    // not advance it, so title/folder changes cannot create false conflicts.
    contentRevision: integer("content_revision").notNull().default(0),
    // Plain-text mirror of `content`, refreshed on every save (and lazily
    // backfilled for notes that predate the column). Exists so content search
    // (ask-your-notes retrieval, ambient recall, thread detection) can run as
    // a cheap ILIKE/substring query instead of walking Lexical JSON per note.
    textContent: text("text_content"),
    // When set, this note belongs to a bubble in the bubble map (and is hidden
    // from the main notes list). Null = a regular standalone note. FK cascades
    // so deleting a bubble (or its ancestors) removes the bubble's notes too.
    bubbleId: uuid("bubble_id").references((): AnyPgColumn => bubbles.id, {
      onDelete: "cascade",
    }),
    // When set, this note is the daily jot for the given calendar date.
    // A unique (owner, dailyDate) index enforces one daily note per day.
    dailyDate: timestamp("daily_date", { mode: "date" }),
    // Stamped whenever the note is opened (full page or dock quick-view) —
    // powers the "Recently opened" list. Null for notes that predate the
    // column; readers fall back to updatedAt.
    lastOpenedAt: timestamp("last_opened_at", { withTimezone: true }),
    // Manual order inside its folder (or among loose notes) for the Explorer's
    // "Manual" sort. 0 = never reordered; ties fall back to creation order.
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => [
    index("notes_owner_idx").on(t.ownerId),
    index("notes_owner_updated_idx").on(t.ownerId, t.updatedAt),
    index("notes_deleted_idx").on(t.deletedAt),
    index("notes_bubble_idx").on(t.bubbleId),
    // Partial so a trashed daily note doesn't block creating a fresh one for
    // the same date.
    uniqueIndex("notes_owner_daily_date_idx")
      .on(t.ownerId, t.dailyDate)
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

// One idempotent morning carry-forward per daily note. The source revision is
// recorded so the carry is a snapshot of the prior day's open bullets, while
// the target remains ordinary editable note content afterward.
export const dailyBulletCarryovers = pgTable(
  "daily_bullet_carryovers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    sourceNoteId: uuid("source_note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    targetNoteId: uuid("target_note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    sourceRevision: integer("source_revision").notNull(),
    bulletCount: integer("bullet_count").notNull(),
    carriedContent: jsonb("carried_content").notNull(),
    // Null while the winner is writing the target note. Concurrent readers
    // wait for this revision instead of returning the pre-carry document.
    appliedRevision: integer("applied_revision"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("daily_bullet_carryovers_owner_idx").on(t.ownerId),
    uniqueIndex("daily_bullet_carryovers_target_uq").on(t.targetNoteId),
  ],
);

// ---------------------------------------------------------------------------
// tags — FLAT labels (ROADMAP item 4: bubbles are the folder system, tags are
// "search/filter chips, no hierarchy UI"). `parentId` survives from the
// abandoned tags-as-folder-tree design and is unread by app code; it has no
// FK in SQL either, so don't start relying on it without adding one.
// `isPinned` + `sortOrder` were repurposed by the agenda: a pinned tag is one
// ruled LINE on the Today page (the "subjects" a school agenda prints on every
// day), in `sortOrder` — written only by `setAgendaLines`/`appendAgendaLine`
// in src/server/tags.ts.
// ---------------------------------------------------------------------------
export const tags = pgTable(
  "tags",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    parentId: uuid("parent_id"),
    isPinned: boolean("is_pinned").notNull().default(false),
    color: text("color"),
    // Manual ordering within a parent.
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("tags_owner_idx").on(t.ownerId),
    index("tags_parent_idx").on(t.parentId),
    // Tags are created by NAME as you type "#health" — case-insensitively
    // unique per owner so find-or-create has something to dedupe against.
    // Without it, two quick-adds racing on a new name make two tags.
    uniqueIndex("tags_owner_name_uq").on(t.ownerId, sql`lower(${t.name})`),
  ],
);

// ---------------------------------------------------------------------------
// note_tags (many-to-many)
// ---------------------------------------------------------------------------
export const noteTags = pgTable(
  "note_tags",
  {
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.noteId, t.tagId] }),
    index("note_tags_tag_idx").on(t.tagId),
  ],
);

// ---------------------------------------------------------------------------
// recurring_tasks — recurrence RULES. Occurrences are ordinary `tasks` rows
// materialized lazily (see src/server/recurring.ts) with `recurringTaskId`
// pointing back here, so they flow through every existing task surface.
// All calendar fields are the user's LOCAL day/time as strings (YYYY-MM-DD /
// HH:MM) — the client supplies them; the server never guesses a timezone.
// ---------------------------------------------------------------------------
export const recurringTasks = pgTable(
  "recurring_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull(),
    freq: recurrenceFreqEnum("freq").notNull(),
    // 0=Sunday … 6=Saturday; set when freq = "weekly".
    weekday: integer("weekday"),
    // Habit-only weekly schedules may select several days (for example Mon +
    // Fri). Plain recurring tasks continue to use `weekday` unchanged.
    weekdays: integer("weekdays").array(),
    // Every N days; set when freq = "interval".
    intervalDays: integer("interval_days"),
    // 1–31, clamped to the month's length; set when freq = "monthly".
    monthDay: integer("month_day"),
    // Reminder wall-clock time "HH:MM" (display chip only for now).
    remindAt: text("remind_at"),
    // Habit start wall-clock time "HH:MM"; when set, the Today page places the
    // habit in the schedule at that time. Independent of remindAt.
    startTime: text("start_time"),
    // Habit length in minutes; only meaningful together with startTime.
    durationMin: integer("duration_min"),
    // Last local date (YYYY-MM-DD) a habit reminder push was sent for this
    // rule — the cron's dedupe so a habit fires at most once per local day.
    lastRemindedDate: text("last_reminded_date"),
    paused: boolean("paused").notNull().default(false),
    // Opt-in (design 16b): when true this rule is a HABIT — it surfaces in the
    // daily note's habit strip with a streak of dots instead of (or alongside)
    // the plain recurring-task chip. Streaks are computed from the materialized
    // occurrences' completedAt, so no separate log table is needed.
    isHabit: boolean("is_habit").notNull().default(false),
    // Which Tasks-page section this rule was created in / belongs to. false =
    // a plain "Recurring task" built with the structured schedule picker (the
    // default); true = a "Rule" typed as a natural-language phrase. Purely a
    // presentation discriminator — the schedule itself is identical either way.
    isRule: boolean("is_rule").notNull().default(false),
    // Local date the schedule counts from (first occurrence >= this day).
    anchorDate: text("anchor_date").notNull(),
    // Optional inclusive final local day for a habit schedule.
    endDate: text("end_date"),
    // Last local date an occurrence was materialized for; the materializer's
    // atomic claim on this column is what makes concurrent reads insert-once.
    lastDate: text("last_date"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("recurring_tasks_owner_idx").on(t.ownerId)],
);

// ---------------------------------------------------------------------------
// tasks (first-class entities)
// ---------------------------------------------------------------------------
export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull(),
    description: text("description"),
    address: text("address"),
    dueAt: timestamp("due_at", { withTimezone: true }),
    // Multiple reminders per task. (Legacy — unused; remindAtLocal below is
    // what the UI reads.)
    remindAts: timestamp("remind_ats", { withTimezone: true }).array(),
    // Reminder wall-clock time "HH:MM" in the user's local timezone (display
    // chip only for now; copied from the rule for recurring occurrences).
    remindAtLocal: text("remind_at_local"),
    // Set when the reminder push for this task was sent (cron dedupe — a task
    // reminder fires at most once).
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    // An absolute instant for a reminder-only snooze. This deliberately does
    // not change dueAt: snoozing a notification never reschedules the task.
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    // Time block on the due day, separate from the reminder above. startMin
    // is minutes from local midnight (0–1439, same convention as
    // calendar_events.start_min); null = no block (the task shows only in
    // task lists). durationMin is the block length, only meaningful with
    // startMin; null = the UI's default length.
    startMin: integer("start_min"),
    durationMin: integer("duration_min"),
    // Set when this task is a materialized occurrence of a recurrence rule.
    // Rule deletion keeps the occurrence (it's a real task the user may have
    // half-done), so SET NULL rather than CASCADE.
    recurringTaskId: uuid("recurring_task_id").references(
      () => recurringTasks.id,
      { onDelete: "set null" },
    ),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    priority: priorityEnum("priority").notNull().default("none"),
    // User-set "this one actually matters" flag. Drives the overdue split:
    // important + overdue renders red, everything else overdue renders calm
    // blue, and the two sit in separate groups. Deliberately a boolean rather
    // than a use of `priority` above — the UI is a two-state star, and the
    // four-level enum has never had a writer.
    important: boolean("important").notNull().default(false),
    // Real subtasks (Tasks details panel, Notes Sidebars design §5b — the
    // owner's call over note-only nesting). A subtask is a full task row;
    // deleting the parent deletes its subtasks. In-note indentation stays a
    // separate, document-level structure.
    parentId: uuid("parent_id").references((): AnyPgColumn => tasks.id, {
      onDelete: "cascade",
    }),
    // "Not now": parked in the Someday list, out of Inbox and Anytime.
    someday: boolean("someday").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("tasks_owner_idx").on(t.ownerId),
    index("tasks_parent_idx").on(t.parentId),
    index("tasks_owner_due_idx").on(t.ownerId, t.dueAt),
    index("tasks_completed_idx").on(t.completedAt),
  ],
);

// ---------------------------------------------------------------------------
// note_tasks (join: which notes a task appears in)
// ---------------------------------------------------------------------------
export const noteTasks = pgTable(
  "note_tasks",
  {
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.noteId, t.taskId] }),
    index("note_tasks_task_idx").on(t.taskId),
  ],
);

// ---------------------------------------------------------------------------
// task_tags (many-to-many, same shape as note_tags) — written by the tagging
// UI on the Tasks page via src/server/tags.ts. Notes are NOT tagged yet:
// `note_tags` exists and is migrated but nothing reads or writes it.
// ---------------------------------------------------------------------------
export const taskTags = pgTable(
  "task_tags",
  {
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    tagId: uuid("tag_id")
      .notNull()
      .references(() => tags.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.tagId] }),
    index("task_tags_tag_idx").on(t.tagId),
  ],
);

// ---------------------------------------------------------------------------
// note_logs — call-log entries. `[[+Target` in a note inserts a log heading;
// everything under that heading is logged onto the TARGET note and shows in
// its Logs panel. The target's own content is never touched — a log is a row
// here, not an edit to the other note.
//
// `id` is minted CLIENT-side (the heading node carries it in the document, the
// way a task node carries its taskId) because the row's identity has to live
// in the note JSON to survive edits: without it, reconciliation couldn't tell
// an edited log from a new one. Reconcile therefore re-checks the owner before
// writing — an id in a document is not proof of anything.
// ---------------------------------------------------------------------------
export const noteLogs = pgTable(
  "note_logs",
  {
    id: uuid("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    /** The note the log was WRITTEN in. */
    sourceNoteId: uuid("source_note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    /** The note being logged TO. */
    targetNoteId: uuid("target_note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    /** The heading's own text, for the entry's label. */
    heading: text("heading").notNull().default(""),
    /** Serialized Lexical blocks under the heading (untyped like notes.content). */
    content: jsonb("content").notNull(),
    /** Plain-text mirror of `content` — what the panel renders. */
    text: text("text").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("note_logs_owner_idx").on(t.ownerId),
    // The panel's query: this note's logs, newest first.
    index("note_logs_target_idx").on(t.targetNoteId, t.createdAt),
    // Reconciliation's query: everything this note currently logs.
    index("note_logs_source_idx").on(t.sourceNoteId),
  ],
);

// ---------------------------------------------------------------------------
// note_links (backlinks between notes)
// ---------------------------------------------------------------------------
export const noteLinks = pgTable(
  "note_links",
  {
    sourceNoteId: uuid("source_note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    targetNoteId: uuid("target_note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.sourceNoteId, t.targetNoteId] }),
    index("note_links_target_idx").on(t.targetNoteId),
  ],
);

// ---------------------------------------------------------------------------
// attachments (file/image metadata; storage handled by the storage adapter)
// ---------------------------------------------------------------------------
export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    noteId: uuid("note_id").references(() => notes.id, {
      onDelete: "set null",
    }),
    kind: attachmentKindEnum("kind").notNull().default("file"),
    // Opaque storage key resolved by the active storage adapter.
    storageKey: text("storage_key").notNull(),
    url: text("url").notNull(),
    mimeType: text("mime_type"),
    fileName: text("file_name"),
    sizeBytes: integer("size_bytes"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("attachments_owner_idx").on(t.ownerId),
    index("attachments_note_idx").on(t.noteId),
  ],
);

// ---------------------------------------------------------------------------
// upload_blobs — raw upload bytes (base64) for the "db" storage driver. The
// local-disk driver is ephemeral on serverless hosts, so image bytes live in
// Postgres until an S3 adapter lands; personal-scale data, capped per file at
// the /api/uploads route. Served by GET /api/uploads/[id].
// ---------------------------------------------------------------------------
export const uploadBlobs = pgTable(
  "upload_blobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    mimeType: text("mime_type").notNull(),
    dataBase64: text("data_base64").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("upload_blobs_owner_idx").on(t.ownerId)],
);

// ---------------------------------------------------------------------------
// bubbles — nested "knowledge map" tree (separate from notes/tags). Each bubble
// has a title, free-text notes, and any number of child bubbles; nesting is
// unlimited. Deleting a bubble cascades to its whole subtree via the
// self-referential FK.
// ---------------------------------------------------------------------------
export const bubbles = pgTable(
  "bubbles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    parentId: uuid("parent_id").references((): AnyPgColumn => bubbles.id, {
      onDelete: "cascade",
    }),
    title: text("title").notNull().default("Untitled"),
    notes: text("notes").notNull().default(""),
    emoji: text("emoji"),
    color: text("color"),
    // Opt-in: when true, this bubble surfaces as a folder in the Notes sidebar
    // (its notes become browsable there). Bubbles stay independent otherwise.
    isFolder: boolean("is_folder").notNull().default(false),
    sortOrder: integer("sort_order").notNull().default(0),
    // Notes Explorer (Notes Sidebars design §3a): a Lucide icon name for the
    // folder (see components/notes/explorer/folder-style.ts) — independent of
    // `emoji`, which the canvas uses — and this folder's own sort, overriding
    // the Explorer's global one ("manual" | "alpha" | "edited" | "created";
    // null = inherit).
    icon: text("icon"),
    sortMode: text("sort_mode"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("bubbles_owner_idx").on(t.ownerId),
    index("bubbles_parent_idx").on(t.parentId),
    // One root (parent_id IS NULL) per owner — backstops the check-then-insert
    // race in getOrCreateRoot, which would otherwise create duplicate roots
    // and silently hide boards created under the losing one.
    uniqueIndex("bubbles_owner_root_uq")
      .on(t.ownerId)
      .where(sql`parent_id is null`),
  ],
);

// ---------------------------------------------------------------------------
// user_settings — one row per owner for the handful of per-user knobs the AI
// features need (calendar feed, feature toggles, scan cursors). Deliberately
// a single wide row rather than a key/value table: the set is small and typed
// access beats stringly-typed lookups.
// ---------------------------------------------------------------------------
export const userSettings = pgTable("user_settings", {
  ownerId: text("owner_id").primaryKey(),
  // Read-only ICS subscription URL (Google/Apple "secret address") that powers
  // meeting mode. Null = meeting mode off.
  calendarIcsUrl: text("calendar_ics_url"),
  // Ambient recall margin cards in the daily editor.
  recallEnabled: boolean("recall_enabled").notNull().default(true),
  // Last time thread detection scanned this owner's notes; the scanner skips
  // itself when nothing changed since.
  threadsScannedAt: timestamp("threads_scanned_at", { withTimezone: true }),
  // Scan cursor for the Gardener (15c) sweep — same "skip when nothing
  // changed since" pattern as threadsScannedAt. (The People scan cursor was
  // dropped when People went AI-free.)
  gardenerScannedAt: timestamp("gardener_scanned_at", { withTimezone: true }),
  // Private forwarding address (design 16c): the local part of the per-user
  // capture address (e.g. "jots-a1b2c3" in jots-a1b2c3@yourapp.co). Generated
  // on first visit to the inbox; null until then.
  captureAddress: text("capture_address"),
  // IANA timezone (e.g. "America/Chicago") captured from the browser on the
  // Settings page. All reminder times in this schema are LOCAL wall-clock
  // strings; this is the one piece of state that lets the reminder cron turn
  // "09:00" into an actual instant for this user. Null = never captured, so
  // no server-side reminders can fire.
  timezone: text("timezone"),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

// ---------------------------------------------------------------------------
// threads — auto-assembled topic threads across notes (design 14b). Detection
// writes these; the user never tags anything. Mentions are snippets pinned to
// the note (and day) they came from. Rescans are idempotent via the unique
// (thread, note, snippet) index.
// ---------------------------------------------------------------------------
export const threads = pgTable(
  "threads",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    topic: text("topic").notNull(),
    status: threadStatusEnum("status").notNull().default("active"),
    // Set when the user promotes the thread to a real note.
    promotedNoteId: uuid("promoted_note_id").references(() => notes.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("threads_owner_idx").on(t.ownerId),
    // One live thread per topic per owner; detection upserts against this.
    uniqueIndex("threads_owner_topic_uq").on(t.ownerId, t.topic),
  ],
);

export const threadMentions = pgTable(
  "thread_mentions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    threadId: uuid("thread_id")
      .notNull()
      .references(() => threads.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    // Short verbatim excerpt from the note where the topic appears.
    snippet: text("snippet").notNull(),
    // The day this mention belongs to: the note's dailyDate when it has one,
    // otherwise the note's updatedAt at scan time.
    mentionDate: timestamp("mention_date", { withTimezone: true }).notNull(),
    // Low-signal mentions collapse in the timeline UI ("3 quieter mentions").
    quiet: boolean("quiet").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("thread_mentions_thread_idx").on(t.threadId),
    index("thread_mentions_note_idx").on(t.noteId),
    uniqueIndex("thread_mentions_dedupe_uq").on(
      t.threadId,
      t.noteId,
      t.snippet,
    ),
  ],
);

// ---------------------------------------------------------------------------
// automations — plain-language rules run on what the user writes (design 14e).
// Every action an automation takes is recorded as a run with enough undo data
// to revert it — no black box.
// ---------------------------------------------------------------------------
export const automations = pgTable(
  "automations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    // The rule exactly as the user wrote it ("when I write a line starting
    // with read:, add it to Reading list"). The model interprets it at run
    // time; there is no compiled form to drift out of sync.
    rule: text("rule").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("automations_owner_idx").on(t.ownerId)],
);

export const automationRuns = pgTable(
  "automation_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    automationId: uuid("automation_id")
      .notNull()
      .references(() => automations.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    // The note whose save triggered the run (informational).
    noteId: uuid("note_id").references(() => notes.id, {
      onDelete: "set null",
    }),
    // Human-readable one-liner: 'added "The Design of Everyday Things"'.
    summary: text("summary").notNull(),
    // Everything needed to revert the action, discriminated on `kind`:
    //   { kind: "create_task", taskId }
    //   { kind: "append_note", noteId, appendedText }
    //   { kind: "flag_task", taskId }
    undoData: jsonb("undo_data"),
    undoneAt: timestamp("undone_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("automation_runs_automation_idx").on(t.automationId),
    index("automation_runs_owner_created_idx").on(t.ownerId, t.createdAt),
  ],
);

// ---------------------------------------------------------------------------
// voice_memos — metadata for captured voice memos (design 14a). Audio bytes go
// through the storage adapter like image uploads; the transcript is inserted
// into the daily note as ordinary content, and this row keeps the raw audio
// attached to it.
// ---------------------------------------------------------------------------
export const voiceMemos = pgTable(
  "voice_memos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    // The (daily) note the transcript landed in.
    noteId: uuid("note_id").references(() => notes.id, {
      onDelete: "set null",
    }),
    url: text("url").notNull(),
    storageKey: text("storage_key"),
    durationSec: integer("duration_sec"),
    transcript: text("transcript").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("voice_memos_owner_idx").on(t.ownerId)],
);

// ---------------------------------------------------------------------------
// meeting_declines — "decline it and it never asks again for that event"
// (design 14c). Keyed by the calendar event's UID (plus start for recurring
// events, folded into the uid string by the caller).
// ---------------------------------------------------------------------------
export const meetingDeclines = pgTable(
  "meeting_declines",
  {
    ownerId: text("owner_id").notNull(),
    eventUid: text("event_uid").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.ownerId, t.eventUid] })],
);

// ---------------------------------------------------------------------------
// week_reviews — cached drafted retrospectives (design 14d), one per owner per
// week. Content is the structured draft; regenerating overwrites it until the
// user inserts it into Sunday's note.
// ---------------------------------------------------------------------------
export const weekReviews = pgTable(
  "week_reviews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    // Local YYYY-MM-DD of the week's Monday (client-supplied, like all local
    // dates in this schema).
    weekStart: text("week_start").notNull(),
    // { done, doneRefs: [{noteId, date, label}], stillOpen, openRefs: [...],
    //   threads: [{topic, mentions}] }
    content: jsonb("content").notNull(),
    // Set once the draft has been inserted into the Sunday daily note.
    insertedNoteId: uuid("inserted_note_id").references(() => notes.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [uniqueIndex("week_reviews_owner_week_uq").on(t.ownerId, t.weekStart)],
);

// ---------------------------------------------------------------------------
// people — auto-maintained page per person the user mentions (design 15a). The
// People scan writes these; the user never creates or files them. `mentions`
// are snippets pinned to the note they came from; `commitments` track what you
// owe them / they owe you. Rescans are idempotent via the unique indexes.
// ---------------------------------------------------------------------------
export const people = pgTable(
  "people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    // Canonical display name as first seen ("Sam"). Matching is done on the
    // lowercased form via the unique index below.
    name: text("name").notNull(),
    // Lowercased name — the identity key the scanner upserts against, so "Sam"
    // and "sam" collapse to one page.
    nameKey: text("name_key").notNull(),
    phone: text("phone"),
    email: text("email"),
    photoUrl: text("photo_url"),
    isFavorite: boolean("is_favorite").notNull().default(false),
    // Denormalized so the list/hover peek don't aggregate mentions every read.
    lastMentionedAt: timestamp("last_mentioned_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("people_owner_idx").on(t.ownerId),
    index("people_owner_namekey_idx").on(t.ownerId, t.nameKey),
  ],
);

// ---------------------------------------------------------------------------
// person_groups — user-made groups on the People page (Notes Sidebars design
// §5e: Work, Music, …). "Everyone" and "Close" (favorites) are virtual. A
// person can sit in any number of groups.
// ---------------------------------------------------------------------------
export const personGroups = pgTable(
  "person_groups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("person_groups_owner_idx").on(t.ownerId)],
);

export const personGroupMembers = pgTable(
  "person_group_members",
  {
    groupId: uuid("group_id")
      .notNull()
      .references(() => personGroups.id, { onDelete: "cascade" }),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.groupId, t.personId] }),
    index("person_group_members_person_idx").on(t.personId),
  ],
);

export const personMentions = pgTable(
  "person_mentions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    noteId: uuid("note_id")
      .notNull()
      .references(() => notes.id, { onDelete: "cascade" }),
    snippet: text("snippet").notNull(),
    mentionDate: timestamp("mention_date", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("person_mentions_person_idx").on(t.personId),
    index("person_mentions_note_idx").on(t.noteId),
    uniqueIndex("person_mentions_dedupe_uq").on(
      t.personId,
      t.noteId,
      t.snippet,
    ),
  ],
);

export const personCommitments = pgTable(
  "person_commitments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    personId: uuid("person_id")
      .notNull()
      .references(() => people.id, { onDelete: "cascade" }),
    ownerId: text("owner_id").notNull(),
    direction: commitmentDirectionEnum("direction").notNull(),
    text: text("text").notNull(),
    // Optional link to a real task (when the commitment maps to one) and the
    // note it was extracted from ("from Tue's 1:1").
    taskId: uuid("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    sourceNoteId: uuid("source_note_id").references(() => notes.id, {
      onDelete: "set null",
    }),
    // Free-text provenance label shown on the row ("from Tue's 1:1").
    contextLabel: text("context_label"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("person_commitments_person_idx").on(t.personId),
    uniqueIndex("person_commitments_dedupe_uq").on(
      t.personId,
      t.direction,
      t.text,
    ),
  ],
);

// ---------------------------------------------------------------------------
// gardener_suggestions — one small tidy-up proposal at a time (design 15c). The
// weekly sweep writes `open` rows; accepting one performs the action (merge /
// archive / link) and marks it `accepted`. `payload` carries the ids the action
// needs, discriminated on `kind`.
// ---------------------------------------------------------------------------
export const gardenerSuggestions = pgTable(
  "gardener_suggestions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    kind: gardenerKindEnum("kind").notNull(),
    status: gardenerStatusEnum("status").notNull().default("open"),
    // Headline shown on the card ("… look like the same note").
    title: text("title").notNull(),
    // Optional evidence line under the headline.
    detail: text("detail"),
    // { kind:"merge_duplicate", noteIds:[a,b] }
    // { kind:"archive_board", bubbleId }
    // { kind:"link_notes", sourceNoteId, targetNoteId }
    payload: jsonb("payload").notNull(),
    // Stable identity of the suggestion so a rescan doesn't re-propose a
    // tidy-up the user already acted on (hash of kind + sorted subject ids).
    dedupeKey: text("dedupe_key").notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("gardener_owner_status_idx").on(t.ownerId, t.status),
    uniqueIndex("gardener_owner_dedupe_uq").on(t.ownerId, t.dedupeKey),
  ],
);

// ---------------------------------------------------------------------------
// task_blocks — timeboxed suggestions for a task on a given local day (design
// 15d). A block is just a note-to-self: the task stays a task, so deleting a
// block never touches the task, and an incomplete block "rolls forward" by
// being re-created on the next day. One block per (task, day); events from the
// calendar are NOT stored here (they're read live from the ICS feed).
// ---------------------------------------------------------------------------
export const taskBlocks = pgTable(
  "task_blocks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    taskId: uuid("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    // Local day the block lives on (YYYY-MM-DD, client-supplied).
    localDate: text("local_date").notNull(),
    // Minutes from midnight (local) for the block's start/end.
    startMin: integer("start_min").notNull(),
    endMin: integer("end_min").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("task_blocks_owner_date_idx").on(t.ownerId, t.localDate),
    uniqueIndex("task_blocks_task_date_uq").on(t.taskId, t.localDate),
  ],
);

// ---------------------------------------------------------------------------
// calendar_events — user-created events (calendar quick-add). Distinct from
// the read-only ICS feed (server/calendar.ts): these are the events the user
// types into the app ("coffee w/ Sam fri 3pm"), and the only calendar data we
// ever write. Times follow the task_blocks convention — a client-supplied
// local day plus minutes from local midnight; both minutes null = all-day.
// An event carries at most one subject (a tag, same palette as task tags) and
// its own free-text notes — both set from the Today page's item panel.
// ---------------------------------------------------------------------------
export const calendarEvents = pgTable(
  "calendar_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    title: text("title").notNull(),
    // Local day the event STARTS on (YYYY-MM-DD, client-supplied).
    localDate: text("local_date").notNull(),
    // Last local day a multi-day event covers, INCLUSIVE. Null (the default,
    // and every pre-existing row) means a single-day event — the span is
    // nullable rather than a mirrored copy of local_date so "spans days" is a
    // property you can read off the row, not one you have to compute.
    endLocalDate: text("end_local_date"),
    // Minutes from midnight (local); null start = all-day event.
    startMin: integer("start_min"),
    endMin: integer("end_min"),
    // The event's subject. Deleting the tag leaves the event unfiled.
    tagId: uuid("tag_id").references(() => tags.id, { onDelete: "set null" }),
    notes: text("notes"),
    // A repeating event is one row: local_date is the first occurrence and
    // `repeat` the rule (null = a one-off). Occurrences are expanded when a
    // range is read (src/lib/event-repeat.ts), never stored.
    repeat: eventRepeatEnum("repeat"),
    // Last local day an occurrence may start on (inclusive); null = forever.
    repeatUntil: text("repeat_until"),
    // Occurrence start days deleted one at a time ("delete this one").
    skipDates: text("skip_dates").array(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("calendar_events_owner_date_idx").on(t.ownerId, t.localDate)],
);

// ---------------------------------------------------------------------------
// capture_inbox — items forwarded to the user's private address (design 16c):
// an email, a shared link, a texted photo. Each lands here with a suggested
// destination already worked out; accepting files it, and everything is opt-in
// (an item with no suggestion just waits). Real inbound wiring is out of scope
// for the MVP — items are seeded via a server action — but the model and UI are
// the real thing.
// ---------------------------------------------------------------------------
export const captureInbox = pgTable(
  "capture_inbox",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    source: captureSourceEnum("source").notNull(),
    status: captureStatusEnum("status").notNull().default("new"),
    title: text("title").notNull(),
    // Short preview line ("…approved with one change…").
    excerpt: text("excerpt"),
    // For link items.
    url: text("url"),
    // For photo items — the stored image (storage adapter), if any.
    attachmentId: uuid("attachment_id").references(() => attachments.id, {
      onDelete: "set null",
    }),
    // Suggested destination: a board (bubble) to file into, plus the label the
    // card shows ("File to Launch checklist"). Null suggestion = "stays here
    // until you decide".
    suggestedBubbleId: uuid("suggested_bubble_id").references(
      () => bubbles.id,
      {
        onDelete: "set null",
      },
    ),
    suggestionLabel: text("suggestion_label"),
    // Why it was suggested ("mentioned in 3 notes").
    suggestionReason: text("suggestion_reason"),
    // The note created when the item is filed.
    filedNoteId: uuid("filed_note_id").references(() => notes.id, {
      onDelete: "set null",
    }),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Inbox triage (Notes Sidebars design §5f): a snoozed item leaves the
    // queue until this instant; `filedAt` powers "Filed today".
    snoozedUntil: timestamp("snoozed_until", { withTimezone: true }),
    filedAt: timestamp("filed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("capture_inbox_owner_status_idx").on(t.ownerId, t.status)],
);

// ---------------------------------------------------------------------------
// push_subscriptions — Web Push subscriptions (one row per browser/device the
// user enabled reminders on). The endpoint URL is globally unique per the Push
// API, so it is the natural key; a re-subscribe from the same browser upserts.
// Rows are pruned when the push service reports the subscription gone (404 /
// 410) — see src/server/push.ts.
// ---------------------------------------------------------------------------
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    ownerId: text("owner_id").notNull(),
    endpoint: text("endpoint").notNull(),
    // Client public key + auth secret from PushSubscription.toJSON().keys.
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    // Informational only ("which device is this?").
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Refreshed whenever the browser re-posts its subscription.
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("push_subscriptions_owner_idx").on(t.ownerId),
    uniqueIndex("push_subscriptions_endpoint_uq").on(t.endpoint),
  ],
);

/**
 * One row per signed-out guest workspace.
 *
 * Guests own real rows in every table above (their `ownerId` is a `guest_…`
 * string), so the only thing missing is a place to record that the workspace
 * exists and when it was last touched — Clerk holds that for real users, and
 * there is no local users table. Without it, purging abandoned guests would
 * mean inferring liveness from row timestamps, which would delete an old note
 * out from under an active guest.
 *
 * The row is the guest's tombstone marker, not their identity: the cookie is
 * the credential, and deleting this row is what makes a guest purgeable.
 */
export const guestSessions = pgTable(
  "guest_sessions",
  {
    ownerId: text("owner_id").primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Touched at most once a day from the app shell; the purge cron reads it.
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    // Set when the guest signs up and their rows are re-owned by the Clerk
    // user. Kept (rather than deleted) so a double-submitted claim is a no-op
    // instead of re-running against an empty workspace.
    claimedByOwnerId: text("claimed_by_owner_id"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
  },
  (t) => [index("guest_sessions_last_seen_idx").on(t.lastSeenAt)],
);

// ---------------------------------------------------------------------------
// Relations (for drizzle's relational query API)
// ---------------------------------------------------------------------------
export const notesRelations = relations(notes, ({ many }) => ({
  noteTags: many(noteTags),
  noteTasks: many(noteTasks),
  attachments: many(attachments),
  outgoingLinks: many(noteLinks, { relationName: "source" }),
  incomingLinks: many(noteLinks, { relationName: "target" }),
  writtenLogs: many(noteLogs, { relationName: "logSource" }),
  receivedLogs: many(noteLogs, { relationName: "logTarget" }),
}));

export const noteLogsRelations = relations(noteLogs, ({ one }) => ({
  source: one(notes, {
    fields: [noteLogs.sourceNoteId],
    references: [notes.id],
    relationName: "logSource",
  }),
  target: one(notes, {
    fields: [noteLogs.targetNoteId],
    references: [notes.id],
    relationName: "logTarget",
  }),
}));

export const tagsRelations = relations(tags, ({ one, many }) => ({
  parent: one(tags, {
    fields: [tags.parentId],
    references: [tags.id],
    relationName: "tag_parent",
  }),
  children: many(tags, { relationName: "tag_parent" }),
  noteTags: many(noteTags),
  taskTags: many(taskTags),
}));

export const noteTagsRelations = relations(noteTags, ({ one }) => ({
  note: one(notes, { fields: [noteTags.noteId], references: [notes.id] }),
  tag: one(tags, { fields: [noteTags.tagId], references: [tags.id] }),
}));

export const tasksRelations = relations(tasks, ({ many }) => ({
  noteTasks: many(noteTasks),
  taskTags: many(taskTags),
}));

export const noteTasksRelations = relations(noteTasks, ({ one }) => ({
  note: one(notes, { fields: [noteTasks.noteId], references: [notes.id] }),
  task: one(tasks, { fields: [noteTasks.taskId], references: [tasks.id] }),
}));

export const taskTagsRelations = relations(taskTags, ({ one }) => ({
  task: one(tasks, { fields: [taskTags.taskId], references: [tasks.id] }),
  tag: one(tags, { fields: [taskTags.tagId], references: [tags.id] }),
}));

export const noteLinksRelations = relations(noteLinks, ({ one }) => ({
  source: one(notes, {
    fields: [noteLinks.sourceNoteId],
    references: [notes.id],
    relationName: "source",
  }),
  target: one(notes, {
    fields: [noteLinks.targetNoteId],
    references: [notes.id],
    relationName: "target",
  }),
}));

export const attachmentsRelations = relations(attachments, ({ one }) => ({
  note: one(notes, { fields: [attachments.noteId], references: [notes.id] }),
}));

export const bubblesRelations = relations(bubbles, ({ one, many }) => ({
  parent: one(bubbles, {
    fields: [bubbles.parentId],
    references: [bubbles.id],
    relationName: "bubble_parent",
  }),
  children: many(bubbles, { relationName: "bubble_parent" }),
}));

// ---------------------------------------------------------------------------
// Inferred types
// ---------------------------------------------------------------------------
export type Note = typeof notes.$inferSelect;
export type NewNote = typeof notes.$inferInsert;
export type Tag = typeof tags.$inferSelect;
export type NewTag = typeof tags.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type RecurringTask = typeof recurringTasks.$inferSelect;
export type NewRecurringTask = typeof recurringTasks.$inferInsert;
export type Attachment = typeof attachments.$inferSelect;
export type NewAttachment = typeof attachments.$inferInsert;
export type Bubble = typeof bubbles.$inferSelect;
export type NewBubble = typeof bubbles.$inferInsert;
export type UserSettings = typeof userSettings.$inferSelect;
export type Thread = typeof threads.$inferSelect;
export type ThreadMention = typeof threadMentions.$inferSelect;
export type Automation = typeof automations.$inferSelect;
export type AutomationRun = typeof automationRuns.$inferSelect;
export type VoiceMemo = typeof voiceMemos.$inferSelect;
export type WeekReview = typeof weekReviews.$inferSelect;
export type Person = typeof people.$inferSelect;
export type NewPerson = typeof people.$inferInsert;
export type PersonMention = typeof personMentions.$inferSelect;
export type PersonCommitment = typeof personCommitments.$inferSelect;
export type GardenerSuggestion = typeof gardenerSuggestions.$inferSelect;
export type TaskBlock = typeof taskBlocks.$inferSelect;
export type NewTaskBlock = typeof taskBlocks.$inferInsert;
export type CaptureInboxItem = typeof captureInbox.$inferSelect;
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscription = typeof pushSubscriptions.$inferInsert;
export type GuestSession = typeof guestSessions.$inferSelect;
