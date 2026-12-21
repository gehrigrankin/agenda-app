import "server-only";

import type { SerializedEditorState } from "lexical";

import { addDays } from "@/lib/dates";
import {
  countDailyBullets,
  hasDailyBulletPrefix,
  openDailyBulletLists,
  prependDailyBullets,
  type DailyBulletBlock,
} from "@/lib/daily-bullets";

import * as carryoversRepo from "./daily-bullet-carryovers";
import { saveNoteContent } from "./note-content";
import * as notesRepo from "./notes";

const CARRY_ATTEMPTS = 3;
const CLAIM_WAIT_ATTEMPTS = 10;
const CLAIM_WAIT_MS = 50;
const STALE_CLAIM_MS = 30_000;

export type DailyNoteWithCarry = {
  note: Awaited<ReturnType<typeof notesRepo.getOrCreateDailyNote>>;
  carriedBulletCount: number;
};

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A second request can lose the unique-claim race while the winner is still
 * saving the note. Wait for the applied revision rather than returning the
 * old target content. The carried snapshot also lets a later request recover
 * a winner that saved the note but died before marking its claim complete.
 */
async function resolveExistingClaim(
  ownerId: string,
  targetId: string,
): Promise<DailyNoteWithCarry | null> {
  for (let attempt = 0; attempt < CLAIM_WAIT_ATTEMPTS; attempt += 1) {
    const existing = await carryoversRepo.getDailyBulletCarryover(
      ownerId,
      targetId,
    );

    // The winner failed and released its claim. The caller may try to claim it.
    if (!existing) return null;

    const note = await notesRepo.getNote(ownerId, targetId);
    if (!note) throw new Error("Daily note disappeared during carry-forward");

    if (
      existing.appliedRevision !== null &&
      note.contentRevision >= existing.appliedRevision
    ) {
      return { note, carriedBulletCount: existing.bulletCount };
    }

    const carriedContent = existing.carriedContent as DailyBulletBlock[];
    if (
      hasDailyBulletPrefix(
        note.content as SerializedEditorState | null,
        carriedContent,
      )
    ) {
      await carryoversRepo.markDailyBulletCarryoverApplied(
        existing.id,
        note.contentRevision,
      );
      return { note, carriedBulletCount: existing.bulletCount };
    }

    if (existing.createdAt.getTime() < Date.now() - STALE_CLAIM_MS) {
      await carryoversRepo.releaseStaleDailyBulletCarryover(
        existing.id,
        new Date(Date.now() - STALE_CLAIM_MS),
      );
      return null;
    }

    await pause(CLAIM_WAIT_MS);
  }

  throw new Error("Daily bullet carry-forward is still in progress");
}

/**
 * Get today's note and, once per target day, prepend yesterday's open bullet
 * rows. The unique target claim makes concurrent home/window requests safe;
 * the content revision check keeps the prepend from clobbering a live edit.
 */
export async function getDailyNoteWithCarry(
  ownerId: string,
  dateStr: string,
  claimRetries = CARRY_ATTEMPTS,
): Promise<DailyNoteWithCarry> {
  const target = await notesRepo.getOrCreateDailyNote(ownerId, dateStr);
  const source = await notesRepo.getDailyNote(ownerId, addDays(dateStr, -1));
  if (!source) return { note: target, carriedBulletCount: 0 };

  const blocks = openDailyBulletLists(
    source.content as SerializedEditorState | null,
  );
  const bulletCount = countDailyBullets(blocks);
  if (bulletCount === 0) return { note: target, carriedBulletCount: 0 };

  const claim = await carryoversRepo.claimDailyBulletCarryover({
      ownerId,
      sourceNoteId: source.id,
      targetNoteId: target.id,
      sourceRevision: source.contentRevision,
      bulletCount,
      carriedContent: blocks,
    });

  if (!claim) {
    const existing = await resolveExistingClaim(ownerId, target.id);
    if (existing) return existing;
    if (claimRetries <= 0) {
      throw new Error("Daily bullet carry-forward claim is blocked");
    }
    return getDailyNoteWithCarry(ownerId, dateStr, claimRetries - 1);
  }

  let contentApplied = false;
  try {
    let current = target;
    for (let attempt = 0; attempt < CARRY_ATTEMPTS; attempt += 1) {
      const next = prependDailyBullets(
        current.content as SerializedEditorState | null,
        blocks,
      );
      const saved = await saveNoteContent(
        ownerId,
        current.id,
        next,
        current.contentRevision,
      );
      if (saved.ok) {
        contentApplied = true;
        await carryoversRepo.markDailyBulletCarryoverApplied(
          claim.id,
          saved.revision,
        );
        const appliedNote = await notesRepo.getNote(ownerId, current.id);
        if (!appliedNote) {
          throw new Error("Daily note disappeared after carry-forward");
        }
        return {
          note: appliedNote,
          carriedBulletCount: bulletCount,
        };
      }
      if (saved.failure.kind !== "conflict") {
        throw new Error(saved.failure.message);
      }
      const refreshed = await notesRepo.getNote(ownerId, current.id);
      if (!refreshed) {
        throw new Error("Daily note disappeared during carry-forward");
      }
      current = refreshed;
    }
    throw new Error("Daily note changed while carrying bullets forward");
  } catch (error) {
    // A failed claim must not permanently suppress the next morning retry.
    // Once content landed, leave the snapshot for the recovery path above;
    // deleting it here could make a retry prepend the same bullets twice.
    if (!contentApplied) {
      await carryoversRepo.releaseDailyBulletCarryover(claim.id);
    }
    throw error;
  }
}
