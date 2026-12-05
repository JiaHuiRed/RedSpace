CREATE TABLE `dream_attempt` (
	`run_id` text PRIMARY KEY,
	`companion_id` text NOT NULL,
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`model_id` text NOT NULL,
	`status` text NOT NULL,
	`claimed_at` integer NOT NULL,
	`finished_at` integer,
	`input_tokens` integer,
	`output_tokens` integer,
	`time_created` integer NOT NULL,
	`time_updated` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `dream_source` (
	`companion_id` text NOT NULL,
	`session_id` text NOT NULL,
	`message_id` text NOT NULL,
	`created_at` integer NOT NULL,
	`consumed` integer DEFAULT 0 NOT NULL,
	`time_created` integer NOT NULL,
	`time_updated` integer NOT NULL,
	CONSTRAINT `dream_source_pk` PRIMARY KEY(`companion_id`, `message_id`)
);
--> statement-breakpoint
CREATE TABLE `dream_state` (
	`companion_id` text PRIMARY KEY,
	`provider_id` text,
	`model_id` text,
	`online_ms` integer DEFAULT 0 NOT NULL,
	`idle_ms` integer DEFAULT 0 NOT NULL,
	`enabled_at` integer,
	`last_source_at` integer,
	`last_attempt_at` integer,
	`last_dream_at` integer,
	`last_result` text,
	`time_created` integer NOT NULL,
	`time_updated` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `dream_attempt_companion_status_idx` ON `dream_attempt` (`companion_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `dream_attempt_companion_message_idx` ON `dream_attempt` (`companion_id`,`message_id`);--> statement-breakpoint
CREATE INDEX `dream_source_pending_idx` ON `dream_source` (`companion_id`,`consumed`,`created_at`);