CREATE TABLE "bus_signal" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"pod_id" text NOT NULL,
	"event" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "bus_signal_created" ON "bus_signal" USING btree ("created_at");