CREATE TABLE `session_recovery_call` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`session_id` text NOT NULL,
	`user_id` text NOT NULL,
	`message_id` text NOT NULL,
	`tool` text NOT NULL,
	`state` text NOT NULL,
	`proof` text,
	CONSTRAINT `fk_session_recovery_call_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `session_recovery` (
	`session_id` text PRIMARY KEY,
	`project_id` text NOT NULL,
	`directory` text NOT NULL,
	`user_id` text NOT NULL,
	`leaf_id` text NOT NULL,
	`version` text NOT NULL,
	`pid` integer NOT NULL,
	`step` integer NOT NULL,
	`tokens` integer DEFAULT 0 NOT NULL,
	`time_updated` integer NOT NULL,
	CONSTRAINT `fk_session_recovery_session_id_session_id_fk` FOREIGN KEY (`session_id`) REFERENCES `session`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX `recovery_call_turn_idx` ON `session_recovery_call` (`session_id`,`user_id`,`id`);