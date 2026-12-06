-- Pre-split V2 schema and journal from 03e97890648 (20260730195856_optional_session_title).
-- Keep this fixture at that revision so the test can apply every later migration.

CREATE TABLE "workspace" (
  "id" text PRIMARY KEY,
  "type" text NOT NULL,
  "name" text DEFAULT '' NOT NULL,
  "branch" text,
  "directory" text,
  "extra" text,
  "project_id" text NOT NULL,
  "time_used" integer NOT NULL,
  CONSTRAINT "fk_workspace_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);

CREATE TABLE "data_migration" (
  "name" text PRIMARY KEY,
  "time_completed" integer NOT NULL
);

CREATE TABLE "account_state" (
  "id" integer PRIMARY KEY,
  "active_account_id" text,
  "active_org_id" text,
  CONSTRAINT "fk_account_state_active_account_id_account_id_fk" FOREIGN KEY ("active_account_id") REFERENCES "account"("id") ON DELETE SET NULL
);

CREATE TABLE "account" (
  "id" text PRIMARY KEY,
  "email" text NOT NULL,
  "url" text NOT NULL,
  "access_token" text NOT NULL,
  "refresh_token" text NOT NULL,
  "token_expiry" integer,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL
);

CREATE TABLE "control_account" (
  "email" text NOT NULL,
  "url" text NOT NULL,
  "access_token" text NOT NULL,
  "refresh_token" text NOT NULL,
  "token_expiry" integer,
  "active" integer NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  CONSTRAINT "control_account_pk" PRIMARY KEY("email", "url")
);

CREATE TABLE "credential" (
  "id" text PRIMARY KEY,
  "integration_id" text,
  "label" text NOT NULL,
  "value" text NOT NULL,
  "connector_id" text,
  "method_id" text,
  "active" integer,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL
);

CREATE TABLE "event_sequence" (
  "aggregate_id" text PRIMARY KEY,
  "seq" integer NOT NULL,
  "owner_id" text
);

CREATE TABLE "event" (
  "id" text PRIMARY KEY,
  "aggregate_id" text NOT NULL,
  "seq" integer NOT NULL,
  "created" integer NOT NULL,
  "type" text NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "fk_event_aggregate_id_event_sequence_aggregate_id_fk" FOREIGN KEY ("aggregate_id") REFERENCES "event_sequence"("aggregate_id") ON DELETE CASCADE
);

CREATE TABLE "kv" (
  "key" text PRIMARY KEY,
  "value" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL
);

CREATE TABLE "permission" (
  "id" text PRIMARY KEY,
  "project_id" text NOT NULL,
  "action" text NOT NULL,
  "resource" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  CONSTRAINT "fk_permission_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);

CREATE TABLE "project_directory" (
  "project_id" text NOT NULL,
  "directory" text NOT NULL,
  "type" text,
  "strategy" text,
  "time_created" integer NOT NULL,
  CONSTRAINT "project_directory_pk" PRIMARY KEY("project_id", "directory"),
  CONSTRAINT "fk_project_directory_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);

CREATE TABLE "project" (
  "id" text PRIMARY KEY,
  "worktree" text NOT NULL,
  "vcs" text,
  "name" text,
  "icon_url" text,
  "icon_url_override" text,
  "icon_color" text,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "time_initialized" integer,
  "sandboxes" text NOT NULL,
  "commands" text
);

CREATE TABLE "instruction_blob" (
  "hash" text PRIMARY KEY,
  "value" text
);

CREATE TABLE "instruction_entry" (
  "session_id" text NOT NULL,
  "key" text NOT NULL,
  "value" text,
  "removed" integer DEFAULT false NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  CONSTRAINT "instruction_entry_pk" PRIMARY KEY("session_id", "key"),
  CONSTRAINT "fk_instruction_entry_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE TABLE "instruction_state" (
  "session_id" text PRIMARY KEY,
  "epoch_start" integer NOT NULL,
  "through_seq" integer NOT NULL,
  "initial_values" text NOT NULL,
  "current_values" text NOT NULL,
  CONSTRAINT "fk_instruction_state_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE TABLE "message" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "fk_message_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE TABLE "part" (
  "id" text PRIMARY KEY,
  "message_id" text NOT NULL,
  "session_id" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "fk_part_message_id_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "message"("id") ON DELETE CASCADE
);

CREATE TABLE "session_message" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL,
  "type" text NOT NULL,
  "seq" integer NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "fk_session_message_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE TABLE "session_pending" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL,
  "type" text NOT NULL,
  "data" text NOT NULL,
  "delivery" text,
  "admitted_seq" integer NOT NULL,
  "time_created" integer NOT NULL,
  CONSTRAINT "fk_session_pending_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE TABLE "session" (
  "id" text PRIMARY KEY,
  "project_id" text NOT NULL,
  "workspace_id" text,
  "parent_id" text,
  "fork_session_id" text,
  "fork_boundary" text,
  "slug" text NOT NULL,
  "directory" text NOT NULL,
  "path" text,
  "title" text,
  "version" text NOT NULL,
  "share_url" text,
  "summary_additions" integer,
  "summary_deletions" integer,
  "summary_files" integer,
  "summary_diffs" text,
  "metadata" text,
  "cost" real DEFAULT 0 NOT NULL,
  "tokens_input" integer DEFAULT 0 NOT NULL,
  "tokens_output" integer DEFAULT 0 NOT NULL,
  "tokens_reasoning" integer DEFAULT 0 NOT NULL,
  "tokens_cache_read" integer DEFAULT 0 NOT NULL,
  "tokens_cache_write" integer DEFAULT 0 NOT NULL,
  "revert" text,
  "permission" text,
  "agent" text,
  "model" text,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "time_compacting" integer,
  "time_archived" integer,
  "time_suspended" integer,
  CONSTRAINT "fk_session_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);

CREATE TABLE "session_share" (
  "session_id" text PRIMARY KEY,
  "id" text NOT NULL,
  "secret" text NOT NULL,
  "url" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  CONSTRAINT "fk_session_share_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE UNIQUE INDEX "event_aggregate_seq_idx" ON "event" ("aggregate_id","seq");

CREATE INDEX "event_aggregate_type_seq_idx" ON "event" ("aggregate_id","type","seq");

CREATE UNIQUE INDEX "permission_project_action_resource_idx" ON "permission" ("project_id","action","resource");

CREATE INDEX "message_session_time_created_id_idx" ON "message" ("session_id","time_created","id");

CREATE INDEX "part_message_id_id_idx" ON "part" ("message_id","id");

CREATE INDEX "part_session_idx" ON "part" ("session_id");

CREATE UNIQUE INDEX "session_message_session_seq_idx" ON "session_message" ("session_id","seq");

CREATE INDEX "session_message_session_type_seq_idx" ON "session_message" ("session_id","type","seq");

CREATE INDEX "session_message_session_time_created_id_idx" ON "session_message" ("session_id","time_created","id");

CREATE INDEX "session_message_time_created_idx" ON "session_message" ("time_created");

CREATE INDEX "session_pending_session_delivery_seq_idx" ON "session_pending" ("session_id","delivery","admitted_seq");

CREATE UNIQUE INDEX "session_pending_session_compaction_idx" ON "session_pending" ("session_id") WHERE "session_pending"."type" = 'compaction';

CREATE UNIQUE INDEX "session_pending_session_admitted_seq_idx" ON "session_pending" ("session_id","admitted_seq");

CREATE INDEX "session_project_idx" ON "session" ("project_id");

CREATE INDEX "session_workspace_idx" ON "session" ("workspace_id");

CREATE INDEX "session_parent_idx" ON "session" ("parent_id");

CREATE INDEX "session_time_suspended_idx" ON "session" ("time_suspended") WHERE "session"."time_suspended" is not null;

CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
INSERT INTO migration (id, time_completed) VALUES
  ('20260127222353_familiar_lady_ursula', 1),
  ('20260211171708_add_project_commands', 1),
  ('20260213144116_wakeful_the_professor', 1),
  ('20260225215848_workspace', 1),
  ('20260227213759_add_session_workspace_id', 1),
  ('20260228203230_blue_harpoon', 1),
  ('20260303231226_add_workspace_fields', 1),
  ('20260309230000_move_org_to_state', 1),
  ('20260312043431_session_message_cursor', 1),
  ('20260323234822_events', 1),
  ('20260410174513_workspace-name', 1),
  ('20260413175956_chief_energizer', 1),
  ('20260423070820_add_icon_url_override', 1),
  ('20260427172553_slow_nightmare', 1),
  ('20260428004200_add_session_path', 1),
  ('20260501142318_next_venus', 1),
  ('20260504145000_add_sync_owner', 1),
  ('20260507164347_add_workspace_time', 1),
  ('20260510033149_session_usage', 1),
  ('20260511000411_data_migration_state', 1),
  ('20260511173437_session-metadata', 1),
  ('20260601010001_normalize_storage_paths', 1),
  ('20260601202201_amazing_prowler', 1),
  ('20260602002951_lowly_union_jack', 1),
  ('20260602182828_add_project_directories', 1),
  ('20260603001617_session_message_projection_indexes', 1),
  ('20260603040000_session_message_projection_order', 1),
  ('20260603141458_session_input_inbox', 1),
  ('20260603160727_jittery_ezekiel_stane', 1),
  ('20260604172448_event_sourced_session_input', 1),
  ('20260605003541_add_session_context_snapshot', 1),
  ('20260605042240_add_context_epoch_agent', 1),
  ('20260611035744_credential', 1),
  ('20260611192811_lush_chimera', 1),
  ('20260612174303_project_dir_strategy', 1),
  ('20260622142730_simplify_session_context_epoch', 1),
  ('20260622170816_reset_v2_session_state', 1),
  ('20260622202450_simplify_session_input', 1),
  ('20260702134641_add_session_context_entry', 1),
  ('20260703090000_reset_v2_event_rename_sweep', 1),
  ('20260703181610_event_created_column', 1),
  ('20260703190000_reset_v2_shell_event_payloads', 1),
  ('20260703200000_reset_v2_session_events', 1),
  ('20260705180000_rename_instructions', 1),
  ('20260706223930_add-session-fork', 1),
  ('20260707010146_durable_session_inbox', 1),
  ('20260707120000_migrate_prelaunch_v2_state', 1),
  ('20260709013000_generic_session_input', 1),
  ('20260709025533_drop-todo', 1),
  ('20260709163752_time_suspended', 1),
  ('20260709190621_session_pending_table', 1),
  ('20260710025429_instruction_sync', 1),
  ('20260716020354_kv', 1),
  ('20260722011141_delete_tool_progress_events', 1),
  ('20260722170000_canonical_tool_results', 1),
  ('20260729022634_session_fork_boundary', 1),
  ('20260730195856_optional_session_title', 1);
