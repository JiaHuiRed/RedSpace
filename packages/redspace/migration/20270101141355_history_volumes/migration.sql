CREATE TABLE `group_history_image` (
	`room_id` text NOT NULL,
	`image_id` text NOT NULL,
	`mime` text NOT NULL,
	`digest` text NOT NULL,
	CONSTRAINT `group_history_image_pk` PRIMARY KEY(`room_id`, `image_id`),
	CONSTRAINT `fk_group_history_image_digest_attachment_blob_digest_fk` FOREIGN KEY (`digest`) REFERENCES `attachment_blob`(`digest`)
);
--> statement-breakpoint
CREATE TABLE `group_history_line` (
	`seq` integer PRIMARY KEY AUTOINCREMENT,
	`room_id` text NOT NULL,
	`id` text NOT NULL,
	`time_created` integer NOT NULL,
	`sender` integer NOT NULL,
	`text` text NOT NULL,
	`storage` text,
	`images` text
);
--> statement-breakpoint
CREATE TABLE `group_history_settings` (
	`room_id` text PRIMARY KEY,
	`revision` integer NOT NULL,
	`settings` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `history_config` (
	`id` integer PRIMARY KEY,
	`enabled` integer DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE `message` ADD `storage` text;--> statement-breakpoint
ALTER TABLE `part` ADD `storage` text;--> statement-breakpoint
ALTER TABLE `attachment_blob` ADD `storage` text;--> statement-breakpoint
CREATE INDEX `group_history_image_digest_idx` ON `group_history_image` (`digest`);--> statement-breakpoint
CREATE UNIQUE INDEX `group_history_line_room_id_id_idx` ON `group_history_line` (`room_id`,`id`);--> statement-breakpoint
CREATE INDEX `group_history_line_room_id_seq_idx` ON `group_history_line` (`room_id`,`seq`);
--> statement-breakpoint
DROP TRIGGER part_attachment_release;
--> statement-breakpoint
CREATE TRIGGER part_attachment_release AFTER DELETE ON part_attachment
WHEN NOT EXISTS (SELECT 1 FROM part_attachment WHERE digest = OLD.digest)
 AND NOT EXISTS (SELECT 1 FROM group_history_image WHERE digest = OLD.digest)
BEGIN
  DELETE FROM attachment_blob WHERE digest = OLD.digest;
END;
--> statement-breakpoint
CREATE TRIGGER group_image_release AFTER DELETE ON group_history_image
WHEN NOT EXISTS (SELECT 1 FROM part_attachment WHERE digest = OLD.digest)
 AND NOT EXISTS (SELECT 1 FROM group_history_image WHERE digest = OLD.digest)
BEGIN
  DELETE FROM attachment_blob WHERE digest = OLD.digest;
END;
