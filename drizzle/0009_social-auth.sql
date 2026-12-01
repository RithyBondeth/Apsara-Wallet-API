ALTER TABLE "users" ALTER COLUMN "email" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "password_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "social_provider" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "social_subject" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_socialProvider_socialSubject_unique" UNIQUE("social_provider","social_subject");