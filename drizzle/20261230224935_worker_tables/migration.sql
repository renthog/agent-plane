CREATE TABLE IF NOT EXISTS `worker_job_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`job_id` text NOT NULL,
	`at_ms` integer NOT NULL,
	`kind` text NOT NULL,
	`actor` text,
	`tool` text,
	`summary` text
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `worker_jobs` (
	`job_id` text PRIMARY KEY,
	`session_id` text,
	`harness` text NOT NULL,
	`external_session_id` text,
	`role` text NOT NULL,
	`cwd` text NOT NULL,
	`model` text,
	`extra_args_json` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`prompt` text NOT NULL,
	`result_text` text,
	`structured_output_json` text,
	`error_detail` text,
	`num_turns` integer,
	`tool_calls` integer DEFAULT 0 NOT NULL,
	`subagent_tool_calls` integer DEFAULT 0 NOT NULL,
	`stats_json` text,
	`files_touched_json` text DEFAULT '[]' NOT NULL,
	`started_at_ms` integer NOT NULL,
	`finished_at_ms` integer
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `worker_sessions` (
	`session_id` text PRIMARY KEY,
	`harness` text NOT NULL,
	`external_session_id` text,
	`role` text NOT NULL,
	`cwd` text NOT NULL,
	`model` text,
	`extra_args_json` text DEFAULT '[]' NOT NULL,
	`last_job_id` text,
	`last_status` text,
	`updated_at_ms` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_worker_job_events_job_id` ON `worker_job_events` (`job_id`,`id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_worker_sessions_external` ON `worker_sessions` (`harness`,`external_session_id`);