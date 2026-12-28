-- destructive-change: reviewed -- managed payment data is intentionally removed with the discontinued billing product surface
DROP TABLE "billing_accounts" CASCADE;--> statement-breakpoint
DROP TABLE "invoices" CASCADE;--> statement-breakpoint
DROP TABLE "managed_usage" CASCADE;--> statement-breakpoint
DROP TABLE "org_billing" CASCADE;--> statement-breakpoint
DROP TABLE "org_member_limits" CASCADE;