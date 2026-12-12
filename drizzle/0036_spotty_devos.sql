CREATE TABLE "daily_bullet_carryovers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" text NOT NULL,
	"source_note_id" uuid NOT NULL,
	"target_note_id" uuid NOT NULL,
	"source_revision" integer NOT NULL,
	"bullet_count" integer NOT NULL,
	"carried_content" jsonb NOT NULL,
	"applied_revision" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "daily_bullet_carryovers" ADD CONSTRAINT "daily_bullet_carryovers_source_note_id_notes_id_fk" FOREIGN KEY ("source_note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "daily_bullet_carryovers" ADD CONSTRAINT "daily_bullet_carryovers_target_note_id_notes_id_fk" FOREIGN KEY ("target_note_id") REFERENCES "public"."notes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "daily_bullet_carryovers_owner_idx" ON "daily_bullet_carryovers" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "daily_bullet_carryovers_target_uq" ON "daily_bullet_carryovers" USING btree ("target_note_id");