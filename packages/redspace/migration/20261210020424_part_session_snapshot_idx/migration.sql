CREATE INDEX `part_session_snapshot_idx` ON `part` (`session_id`,`message_id`,`id`) WHERE json_extract("part"."data", '$.type') IN ('step-start', 'step-finish')
        AND json_extract("part"."data", '$.snapshot') IS NOT NULL;--> statement-breakpoint
-- Give the planner statistics for the new partial index without re-analyzing all part indexes.
ANALYZE part_session_snapshot_idx;
