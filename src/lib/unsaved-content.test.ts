import type { SerializedEditorState } from "lexical";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clearUnsavedStash,
  formatStashAge,
  readUnsavedStash,
  writeUnsavedStash,
} from "./unsaved-content";

const content = {
  root: { type: "root", version: 1, children: [] },
} as unknown as SerializedEditorState;

describe("unsaved content recovery", () => {
  const values = new Map<string, string>();

  beforeEach(() => {
    values.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  it("round-trips unacknowledged editor content across a reload", () => {
    writeUnsavedStash("note-1", content);

    expect(readUnsavedStash("note-1")).toMatchObject({ content });
    expect(readUnsavedStash("note-1")?.at).toEqual(expect.any(Number));
  });

  it("keeps independent editor recovery keys isolated", () => {
    writeUnsavedStash("note-1", content);
    writeUnsavedStash("card.note-1.anchor-1", content);
    clearUnsavedStash("note-1");

    expect(readUnsavedStash("note-1")).toBeNull();
    expect(readUnsavedStash("card.note-1.anchor-1")).not.toBeNull();
  });

  it("keeps the latest failed attempt for a note", () => {
    const later = {
      root: {
        type: "root",
        version: 1,
        children: [{ type: "paragraph", children: [] }],
      },
    } as unknown as SerializedEditorState;

    writeUnsavedStash("note-1", content);
    writeUnsavedStash("note-1", later);

    expect(readUnsavedStash("note-1")?.content).toEqual(later);
  });

  it("treats corrupt or partial storage data as no recovery", () => {
    values.set("agenda.unsaved.note-1", '{"at":1700000000000,"content":{');
    expect(readUnsavedStash("note-1")).toBeNull();

    values.set("agenda.unsaved.note-1", JSON.stringify({ at: Date.now() }));
    expect(readUnsavedStash("note-1")).toBeNull();

    values.set(
      "agenda.unsaved.note-1",
      JSON.stringify({ at: "not-a-number", content }),
    );
    expect(readUnsavedStash("note-1")).toBeNull();
  });

  it("does not throw when storage quota blocks a recovery write", () => {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    expect(() => writeUnsavedStash("note-1", content)).not.toThrow();
    expect(readUnsavedStash("note-1")).toBeNull();
  });

  it("does not throw when private-mode storage blocks a read", () => {
    vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new DOMException("Access denied", "SecurityError");
    });

    expect(readUnsavedStash("note-1")).toBeNull();
  });

  it("does not throw when storage blocks clearing a recovery", () => {
    writeUnsavedStash("note-1", content);
    vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
      throw new DOMException("Access denied", "SecurityError");
    });

    expect(() => clearUnsavedStash("note-1")).not.toThrow();
  });

  it("keeps daily-note recovery under the same key autosave writes", () => {
    const dailyNoteId = "daily-note-today";
    writeUnsavedStash(dailyNoteId, content);

    expect(readUnsavedStash(dailyNoteId)?.content).toEqual(content);
  });
});

describe("formatStashAge", () => {
  const now = Date.parse("2026-12-15T11:00:00.000Z");

  it("names a just-written stash", () => {
    expect(formatStashAge(now - 10_000, now)).toBe("a moment ago");
  });

  it("counts minutes for recent stashes", () => {
    expect(formatStashAge(now - 60_000, now)).toBe("1 minute ago");
    expect(formatStashAge(now - 5 * 60_000, now)).toBe("5 minutes ago");
  });
});
