CREATE TABLE `reminder_run` (
	`id` text PRIMARY KEY,
	`reminder_id` text NOT NULL,
	`text` text NOT NULL,
	`scheduled_at` integer NOT NULL,
	`delivered_at` integer NOT NULL,
	`announced_at` integer,
	CONSTRAINT `fk_reminder_run_reminder_id_reminder_id_fk` FOREIGN KEY (`reminder_id`) REFERENCES `reminder`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TABLE `reminder` (
	`id` text PRIMARY KEY,
	`text` text NOT NULL,
	`schedule` text NOT NULL,
	`next_at` integer,
	`paused` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `reminder_run_announcement_idx` ON `reminder_run` (`announced_at`,`delivered_at`);--> statement-breakpoint
CREATE INDEX `reminder_run_delivered_at_idx` ON `reminder_run` (`delivered_at`);--> statement-breakpoint
CREATE INDEX `reminder_due_idx` ON `reminder` (`paused`,`next_at`);