ALTER TABLE "recurring_rules" ADD COLUMN "anchor_day" smallint;--> statement-breakpoint
UPDATE "recurring_rules"
SET "anchor_day" = EXTRACT(DAY FROM "next_due" AT TIME ZONE 'Asia/Phnom_Penh');--> statement-breakpoint
ALTER TABLE "recurring_rules" ALTER COLUMN "anchor_day" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "recurring_rules" ADD CONSTRAINT "recurring_anchor_day_check" CHECK ("recurring_rules"."anchor_day" between 1 and 31);
