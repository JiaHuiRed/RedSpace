CREATE TABLE `message_usage` (
	`message_id` text PRIMARY KEY,
	`data` text,
	CONSTRAINT `fk_message_usage_message_id_message_id_fk` FOREIGN KEY (`message_id`) REFERENCES `message`(`id`) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE TRIGGER `message_usage_changed` AFTER UPDATE OF `data` ON `message`
BEGIN
  DELETE FROM `message_usage` WHERE `message_id` = OLD.`id`;
END;
--> statement-breakpoint
-- Existing flight_scope triggers turn a step rewrite into delete + insert,
-- including a change of owner. Don't decode tool/attachment JSON again.
CREATE TRIGGER `message_usage_step_added` AFTER INSERT ON `flight_scope` WHEN NEW.`kind` = 'step'
BEGIN
  DELETE FROM `message_usage` WHERE `message_id` = NEW.`message_id`;
END;
--> statement-breakpoint
CREATE TRIGGER `message_usage_step_removed` AFTER DELETE ON `flight_scope` WHEN OLD.`kind` = 'step'
BEGIN
  DELETE FROM `message_usage` WHERE `message_id` = OLD.`message_id`;
END;
