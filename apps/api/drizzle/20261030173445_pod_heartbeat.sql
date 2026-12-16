CREATE TABLE "pod_heartbeat" (
	"pod_id" text PRIMARY KEY NOT NULL,
	"token" text,
	"beat_at" timestamp with time zone DEFAULT now() NOT NULL
);
