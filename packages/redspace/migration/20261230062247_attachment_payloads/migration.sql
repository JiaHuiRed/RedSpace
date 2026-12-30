CREATE TABLE `attachment_blob` (
	`digest` text PRIMARY KEY,
	`data` blob NOT NULL
);
--> statement-breakpoint
CREATE TABLE `part_attachment` (
	`part_id` text NOT NULL,
	`digest` text NOT NULL,
	`copies` integer NOT NULL,
	CONSTRAINT `part_attachment_pk` PRIMARY KEY(`part_id`, `digest`),
	CONSTRAINT `fk_part_attachment_part_id_part_id_fk` FOREIGN KEY (`part_id`) REFERENCES `part`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_part_attachment_digest_attachment_blob_digest_fk` FOREIGN KEY (`digest`) REFERENCES `attachment_blob`(`digest`)
);
--> statement-breakpoint
CREATE INDEX `part_attachment_digest_idx` ON `part_attachment` (`digest`);
--> statement-breakpoint
-- A message/session cascade must have exactly the same lifetime semantics as
-- deleting one attachment. Replacing a part keeps links to unchanged bytes.
CREATE TRIGGER part_attachment_replaced AFTER UPDATE OF data ON part
BEGIN
  DELETE FROM part_attachment
  WHERE part_id = OLD.id AND CASE
    WHEN NOT json_valid(NEW.data) THEN 1
    WHEN json_extract(NEW.data, '$.type') = 'file' THEN
      json_extract(NEW.data, '$.url') IS NOT ('redspace-internal:attachment-v1:' || digest)
    WHEN json_extract(NEW.data, '$.type') = 'tool' AND json_extract(NEW.data, '$.state.status') = 'completed' THEN
      NOT EXISTS (SELECT 1 FROM json_each(NEW.data, '$.state.attachments') AS f
                  WHERE f.type = 'object' AND json_extract(f.value, '$.url') = 'redspace-internal:attachment-v1:' || digest)
    ELSE 1 END;
END;
--> statement-breakpoint
CREATE TRIGGER part_attachment_release AFTER DELETE ON part_attachment
WHEN NOT EXISTS (SELECT 1 FROM part_attachment WHERE digest = OLD.digest)
BEGIN
  DELETE FROM attachment_blob WHERE digest = OLD.digest;
END;
