DROP INDEX IF EXISTS `session_project_idx`;--> statement-breakpoint
DROP INDEX IF EXISTS `session_parent_idx`;--> statement-breakpoint
CREATE INDEX `session_project_updated_id_idx` ON `session` (`project_id`,`time_updated`,`id`);--> statement-breakpoint
CREATE INDEX `session_parent_updated_id_idx` ON `session` (`parent_id`,`time_updated`,`id`);