import type { SerializedEditorState } from "lexical";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("./daily-bullet-carryovers", () => ({
  claimDailyBulletCarryover: vi.fn(),
  getDailyBulletCarryover: vi.fn(),
  markDailyBulletCarryoverApplied: vi.fn(),
  releaseDailyBulletCarryover: vi.fn(),
  releaseStaleDailyBulletCarryover: vi.fn(),
}));
vi.mock("./note-content", () => ({ saveNoteContent: vi.fn() }));
vi.mock("./notes", () => ({
  getOrCreateDailyNote: vi.fn(),
  getDailyNote: vi.fn(),
  getNote: vi.fn(),
}));

import { openDailyBulletLists, prependDailyBullets } from "@/lib/daily-bullets";
import * as carryoversRepo from "./daily-bullet-carryovers";
import { getDailyNoteWithCarry } from "./daily-bullets";
import { saveNoteContent } from "./note-content";
import * as notesRepo from "./notes";

const sourceContent = {
  root: {
    type: "root",
    version: 1,
    children: [
      {
        type: "list",
        version: 1,
        listType: "bullet",
        children: [
          {
            type: "listitem",
            version: 1,
            children: [{ type: "text", version: 1, text: "carry me", format: 0 }],
          },
        ],
      },
    ],
  },
} as unknown as SerializedEditorState;

const targetContent = {
  root: {
    type: "root",
    version: 1,
    children: [{ type: "paragraph", version: 1, children: [] }],
  },
} as unknown as SerializedEditorState;

const blocks = openDailyBulletLists(sourceContent);
const appliedContent = prependDailyBullets(targetContent, blocks);

const source = {
  id: "00000000-0000-0000-0000-000000000001",
  content: sourceContent,
  contentRevision: 7,
};
const target = {
  id: "00000000-0000-0000-0000-000000000002",
  content: targetContent,
  contentRevision: 0,
  deletedAt: null,
};
const appliedTarget = {
  ...target,
  content: appliedContent,
  contentRevision: 1,
};
const claim = {
  id: "00000000-0000-0000-0000-000000000003",
  ownerId: "owner",
  sourceNoteId: source.id,
  targetNoteId: target.id,
  sourceRevision: 7,
  bulletCount: 1,
  carriedContent: blocks,
  appliedRevision: null,
  createdAt: new Date(),
};

describe("getDailyNoteWithCarry", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(notesRepo.getOrCreateDailyNote).mockResolvedValue(target as never);
    vi.mocked(notesRepo.getDailyNote).mockResolvedValue(source as never);
  });

  it("claims, saves, and marks one carry as applied", async () => {
    vi.mocked(carryoversRepo.claimDailyBulletCarryover).mockResolvedValue(
      claim as never,
    );
    vi.mocked(saveNoteContent).mockResolvedValue({ ok: true, revision: 1 });
    vi.mocked(notesRepo.getNote).mockResolvedValue(appliedTarget as never);

    await expect(
      getDailyNoteWithCarry("owner", "2026-08-17"),
    ).resolves.toEqual({ note: appliedTarget, carriedBulletCount: 1 });

    expect(saveNoteContent).toHaveBeenCalledTimes(1);
    expect(
      carryoversRepo.markDailyBulletCarryoverApplied,
    ).toHaveBeenCalledWith(claim.id, 1);
  });

  it("does not prepend again when a later request sees the applied claim", async () => {
    vi.mocked(carryoversRepo.claimDailyBulletCarryover)
      .mockResolvedValueOnce(claim as never)
      .mockResolvedValueOnce(null);
    vi.mocked(saveNoteContent).mockResolvedValue({ ok: true, revision: 1 });
    vi.mocked(notesRepo.getNote).mockResolvedValue(appliedTarget as never);
    vi.mocked(carryoversRepo.getDailyBulletCarryover).mockResolvedValue({
      ...claim,
      appliedRevision: 1,
    } as never);

    await getDailyNoteWithCarry("owner", "2026-08-17");
    await expect(
      getDailyNoteWithCarry("owner", "2026-08-17"),
    ).resolves.toEqual({ note: appliedTarget, carriedBulletCount: 1 });

    expect(saveNoteContent).toHaveBeenCalledTimes(1);
  });

  it("waits for a concurrent winner instead of returning stale target content", async () => {
    vi.mocked(carryoversRepo.claimDailyBulletCarryover).mockResolvedValue(null);
    vi.mocked(carryoversRepo.getDailyBulletCarryover)
      .mockResolvedValueOnce(claim as never)
      .mockResolvedValueOnce({ ...claim, appliedRevision: 1 } as never);
    vi.mocked(notesRepo.getNote)
      .mockResolvedValueOnce(target as never)
      .mockResolvedValueOnce(appliedTarget as never);

    await expect(
      getDailyNoteWithCarry("owner", "2026-08-17"),
    ).resolves.toEqual({ note: appliedTarget, carriedBulletCount: 1 });

    expect(saveNoteContent).not.toHaveBeenCalled();
    expect(carryoversRepo.getDailyBulletCarryover).toHaveBeenCalledTimes(2);
  });

  it("does not prepend again when a lost save response already applied the prefix", async () => {
    vi.mocked(carryoversRepo.claimDailyBulletCarryover).mockResolvedValue(
      claim as never,
    );
    vi.mocked(saveNoteContent).mockResolvedValue({
      ok: false,
      failure: {
        kind: "server",
        message: "The server couldn't save this: fetch failed",
        needsReload: false,
        retryable: true,
      },
    });
    vi.mocked(notesRepo.getNote).mockResolvedValue(appliedTarget as never);

    await expect(
      getDailyNoteWithCarry("owner", "2026-08-17"),
    ).resolves.toEqual({ note: appliedTarget, carriedBulletCount: 1 });

    expect(saveNoteContent).toHaveBeenCalledTimes(1);
    expect(
      carryoversRepo.markDailyBulletCarryoverApplied,
    ).toHaveBeenCalledWith(claim.id, 1);
    expect(carryoversRepo.releaseDailyBulletCarryover).not.toHaveBeenCalled();
  });

  it("does not prepend again after a conflict whose refresh already has the prefix", async () => {
    vi.mocked(carryoversRepo.claimDailyBulletCarryover).mockResolvedValue(
      claim as never,
    );
    vi.mocked(saveNoteContent).mockResolvedValue({
      ok: false,
      failure: {
        kind: "conflict",
        message: "This note changed somewhere else.",
        needsReload: true,
        retryable: false,
      },
    });
    vi.mocked(notesRepo.getNote).mockResolvedValue(appliedTarget as never);

    await expect(
      getDailyNoteWithCarry("owner", "2026-08-17"),
    ).resolves.toEqual({ note: appliedTarget, carriedBulletCount: 1 });

    expect(saveNoteContent).toHaveBeenCalledTimes(1);
    expect(
      carryoversRepo.markDailyBulletCarryoverApplied,
    ).toHaveBeenCalledWith(claim.id, 1);
    expect(carryoversRepo.releaseDailyBulletCarryover).not.toHaveBeenCalled();
  });

  it("releases the claim when a failed save did not land the prefix", async () => {
    vi.mocked(carryoversRepo.claimDailyBulletCarryover).mockResolvedValue(
      claim as never,
    );
    vi.mocked(saveNoteContent).mockResolvedValue({
      ok: false,
      failure: {
        kind: "server",
        message: "The server couldn't save this: fetch failed",
        needsReload: false,
        retryable: true,
      },
    });
    vi.mocked(notesRepo.getNote).mockResolvedValue(target as never);

    await expect(getDailyNoteWithCarry("owner", "2026-08-17")).rejects.toThrow(
      "The server couldn't save this: fetch failed",
    );

    expect(saveNoteContent).toHaveBeenCalledTimes(1);
    expect(carryoversRepo.markDailyBulletCarryoverApplied).not.toHaveBeenCalled();
    expect(carryoversRepo.releaseDailyBulletCarryover).toHaveBeenCalledWith(
      claim.id,
    );
  });
});
