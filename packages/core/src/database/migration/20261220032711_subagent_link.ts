import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261220032711_subagent_link",
  statements: [
    `
        CREATE TABLE \`subagent_link\` (
          \`child_id\` text PRIMARY KEY,
          \`parent_id\` text NOT NULL,
          \`agent\` text NOT NULL,
          CONSTRAINT \`fk_subagent_link_child_id_session_v2_id_fk\` FOREIGN KEY (\`child_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE,
          CONSTRAINT \`fk_subagent_link_parent_id_session_v2_id_fk\` FOREIGN KEY (\`parent_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
    `CREATE INDEX \`subagent_link_parent_idx\` ON \`subagent_link\` (\`parent_id\`);`,
  ],
}

export default migration
