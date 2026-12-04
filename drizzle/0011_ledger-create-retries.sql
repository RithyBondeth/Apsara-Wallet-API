CREATE TABLE "ledger_create_requests" (
	"user_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"request_id" uuid NOT NULL,
	"fingerprint" text NOT NULL,
	"record_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	CONSTRAINT "ledger_create_requests_user_id_operation_request_id_pk" PRIMARY KEY("user_id","operation","request_id")
);
--> statement-breakpoint
ALTER TABLE "transfers" DROP CONSTRAINT "transfers_from_wallet_id_wallets_id_fk";
--> statement-breakpoint
ALTER TABLE "transfers" DROP CONSTRAINT "transfers_to_wallet_id_wallets_id_fk";
--> statement-breakpoint
ALTER TABLE "ledger_create_requests" ADD CONSTRAINT "ledger_create_requests_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_from_wallet_id_wallets_id_fk" FOREIGN KEY ("from_wallet_id") REFERENCES "public"."wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_to_wallet_id_wallets_id_fk" FOREIGN KEY ("to_wallet_id") REFERENCES "public"."wallets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transfers_from_wallet_idx" ON "transfers" USING btree ("from_wallet_id");--> statement-breakpoint
CREATE INDEX "transfers_to_wallet_idx" ON "transfers" USING btree ("to_wallet_id");