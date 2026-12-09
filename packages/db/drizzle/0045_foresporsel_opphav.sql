ALTER TABLE "access_request" ADD COLUMN "ip_address" text;--> statement-breakpoint
ALTER TABLE "access_request" ADD COLUMN "country" text;--> statement-breakpoint
ALTER TABLE "access_request" ADD COLUMN "user_agent" text;--> statement-breakpoint
CREATE INDEX "access_request_ip_address_index" ON "access_request" USING btree ("ip_address");