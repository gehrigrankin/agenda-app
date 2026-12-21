import "server-only";

import { and, eq, isNull, lt } from "drizzle-orm";

import { db } from "@/db";
import { dailyBulletCarryovers } from "@/db/schema";
import type { DailyBulletBlock } from "@/lib/daily-bullets";

export type DailyBulletCarryover =
  typeof dailyBulletCarryovers.$inferSelect;

export async function claimDailyBulletCarryover(input: {
  ownerId: string;
  sourceNoteId: string;
  targetNoteId: string;
  sourceRevision: number;
  bulletCount: number;
  carriedContent: DailyBulletBlock[];
}): Promise<DailyBulletCarryover | null> {
  const [claim] = await db
    .insert(dailyBulletCarryovers)
    .values(input)
    .onConflictDoNothing({ target: dailyBulletCarryovers.targetNoteId })
    .returning();
  return claim ?? null;
}

export async function getDailyBulletCarryover(
  ownerId: string,
  targetNoteId: string,
): Promise<DailyBulletCarryover | null> {
  // The unique index is on target_note_id alone. Guest claim historically
  // skipped this table, so a leftover row may still carry the guest ownerId
  // after the notes themselves were re-owned. Look up by the unique key, then
  // adopt the row so later owner-scoped work sees the signed-in owner.
  const [claim] = await db
    .select()
    .from(dailyBulletCarryovers)
    .where(eq(dailyBulletCarryovers.targetNoteId, targetNoteId))
    .limit(1);
  if (!claim) return null;
  if (claim.ownerId === ownerId) return claim;
  await db
    .update(dailyBulletCarryovers)
    .set({ ownerId })
    .where(eq(dailyBulletCarryovers.id, claim.id));
  return { ...claim, ownerId };
}

export async function markDailyBulletCarryoverApplied(
  id: string,
  revision: number,
): Promise<void> {
  await db
    .update(dailyBulletCarryovers)
    .set({ appliedRevision: revision })
    .where(
      and(
        eq(dailyBulletCarryovers.id, id),
        isNull(dailyBulletCarryovers.appliedRevision),
      ),
    );
}

export async function releaseDailyBulletCarryover(id: string): Promise<void> {
  await db
    .delete(dailyBulletCarryovers)
    .where(
      and(
        eq(dailyBulletCarryovers.id, id),
        isNull(dailyBulletCarryovers.appliedRevision),
      ),
    );
}

export async function releaseStaleDailyBulletCarryover(
  id: string,
  cutoff: Date,
): Promise<void> {
  await db
    .delete(dailyBulletCarryovers)
    .where(
      and(
        eq(dailyBulletCarryovers.id, id),
        isNull(dailyBulletCarryovers.appliedRevision),
        lt(dailyBulletCarryovers.createdAt, cutoff),
      ),
    );
}
