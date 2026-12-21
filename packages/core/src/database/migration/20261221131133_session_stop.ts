import type { DatabaseMigration } from "../migration.js"

const migration: DatabaseMigration.Migration = {
  id: "20261221131133_session_stop",
  statements: [
    `
        CREATE TABLE \`session_stop\` (
          \`id\` text PRIMARY KEY,
          \`session_id\` text NOT NULL,
          CONSTRAINT \`fk_session_stop_session_id_session_v2_id_fk\` FOREIGN KEY (\`session_id\`) REFERENCES \`session_v2\`(\`id\`) ON DELETE CASCADE
        );
      `,
  ],
}

export default migration
