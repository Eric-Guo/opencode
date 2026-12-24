import { Effect } from "effect"
import type { DatabaseMigration } from "../migration.js"
import machines from "./20261119211416_machine.js"
import machineKeys from "./20261120004954_machine-key.js"
import clients from "./20261231175924_stiff_scarecrow.js"
import workers from "./20270101011822_device_linked_worker.js"

// The previous SigmaAgents server reads these tables at startup, including revoked
// sessions. A rollback can pair or revoke devices too, so a one-time copy is unsafe.
const migration: DatabaseMigration.Migration = {
  id: "20270102110000_device_rollback",
  up: (tx) =>
    Effect.gen(function* () {
      // Fresh databases and databases already upgraded by upstream lack the old tables.
      const tables = yield* tx.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
      const names = new Set(tables.map((row) => row.name))
      for (const source of [
        ...(names.has("machine") ? [] : [machines, machineKeys]),
        ...(names.has("device_client") ? [] : [clients, workers]),
      ]) {
        if ("statements" in source) {
          for (const statement of source.statements) yield* tx.run(statement)
        }
      }

      // Link split a dual-role device into independent client and worker identities.
      yield* tx.run("UPDATE device_client SET worker_id = NULL, worker_key = NULL WHERE worker_id IS NOT NULL")
      yield* tx.run(`INSERT OR IGNORE INTO device_client
        (id, name, role, platform, key, token_hash, time_created, time_last_seen)
        SELECT id, name, 'client', platform, key, token_hash, time_created, coalesce(time_last_seen, time_created)
        FROM device WHERE capability = 'client' AND legacy = 0 AND id NOT GLOB 'old_*'`)
      yield* tx.run(`INSERT OR IGNORE INTO device_legacy_token
        (id, token_hash, user_agent, first_seen, last_seen, revoked_at)
        SELECT id, token_hash, platform, time_created, coalesce(time_last_seen, time_created), time_revoked
        FROM device WHERE legacy = 1 OR id GLOB 'old_*'`)
      yield* tx.run(`DELETE FROM machine WHERE NOT EXISTS (SELECT 1 FROM device WHERE worker_name = machine.id)`)
      yield* tx.run(`INSERT INTO machine (id, key, time_created)
        SELECT worker_name, key, time_created FROM device WHERE worker_name IS NOT NULL
        ON CONFLICT(id) DO UPDATE SET key = excluded.key`)

      yield* tx.run(`CREATE TRIGGER device_rollback_insert AFTER INSERT ON device BEGIN
        INSERT INTO device_client (id, name, role, platform, key, token_hash, time_created, time_last_seen)
          SELECT NEW.id, NEW.name, 'client', NEW.platform, NEW.key, NEW.token_hash, NEW.time_created, coalesce(NEW.time_last_seen, NEW.time_created)
          WHERE NEW.capability = 'client' AND NEW.legacy = 0 AND NOT EXISTS (SELECT 1 FROM device_client WHERE id = NEW.id);
        INSERT INTO device_legacy_token (id, token_hash, user_agent, first_seen, last_seen, revoked_at)
          SELECT NEW.id, NEW.token_hash, NEW.platform, NEW.time_created, coalesce(NEW.time_last_seen, NEW.time_created), NEW.time_revoked
          WHERE NEW.legacy = 1 AND NOT EXISTS (SELECT 1 FROM device_legacy_token WHERE id = NEW.id);
        INSERT INTO machine (id, key, time_created)
          SELECT NEW.worker_name, NEW.key, NEW.time_created
          WHERE NEW.worker_name IS NOT NULL AND NOT EXISTS (SELECT 1 FROM machine WHERE id = NEW.worker_name);
      END`)
      yield* tx.run(`CREATE TRIGGER device_rollback_update AFTER UPDATE OF key, time_revoked ON device BEGIN
        UPDATE device_client SET key = NEW.key, name = NEW.name, platform = NEW.platform WHERE id = NEW.id;
        UPDATE device_legacy_token SET revoked_at = NEW.time_revoked WHERE id = NEW.id AND revoked_at IS NOT NEW.time_revoked;
        UPDATE machine SET key = NEW.key WHERE id = NEW.worker_name AND key IS NOT NEW.key;
      END`)
      yield* tx.run(`CREATE TRIGGER device_rollback_delete AFTER DELETE ON device BEGIN
        DELETE FROM device_client WHERE id = OLD.id;
        DELETE FROM machine WHERE id = OLD.worker_name;
      END`)

      yield* tx.run(`CREATE TRIGGER device_client_insert AFTER INSERT ON device_client
        WHEN NOT EXISTS (SELECT 1 FROM device WHERE id = NEW.id) BEGIN
        INSERT INTO device (id, name, capability, platform, key, token_hash, time_created, time_last_seen)
        VALUES (NEW.id, NEW.name, 'client', NEW.platform, NEW.key, NEW.token_hash, NEW.time_created, NEW.time_last_seen);
      END`)
      yield* tx.run(`CREATE TRIGGER device_client_delete AFTER DELETE ON device_client BEGIN
        DELETE FROM device WHERE id = OLD.id AND capability = 'client';
      END`)
      yield* tx.run(`CREATE TRIGGER device_legacy_insert AFTER INSERT ON device_legacy_token
        WHEN NOT EXISTS (SELECT 1 FROM device WHERE id = NEW.id) BEGIN
        INSERT INTO device (id, capability, platform, token_hash, legacy, time_revoked, time_created, time_last_seen)
        VALUES (NEW.id, 'client', NEW.user_agent, NEW.token_hash, 1, NEW.revoked_at, NEW.first_seen, NEW.last_seen);
      END`)
      yield* tx.run(`CREATE TRIGGER device_legacy_revoke AFTER UPDATE OF revoked_at ON device_legacy_token
        WHEN NEW.revoked_at IS NOT NULL BEGIN
        UPDATE device SET key = NULL, legacy = 1, time_revoked = NEW.revoked_at WHERE id = NEW.id AND time_revoked IS NULL;
      END`)
      yield* tx.run(`CREATE TRIGGER machine_insert AFTER INSERT ON machine
        WHEN NOT EXISTS (SELECT 1 FROM device WHERE worker_name = NEW.id) BEGIN
        INSERT INTO device (id, name, capability, worker_name, key, time_created)
        VALUES ('dev_' || lower(hex(randomblob(12))), NEW.id, 'worker', NEW.id, NEW.key, NEW.time_created);
      END`)
      yield* tx.run(`CREATE TRIGGER machine_key_update AFTER UPDATE OF key ON machine BEGIN
        UPDATE device SET key = NEW.key WHERE worker_name = NEW.id AND key IS NOT NEW.key;
      END`)
      yield* tx.run(`CREATE TRIGGER machine_delete AFTER DELETE ON machine BEGIN
        UPDATE device_client SET worker_id = NULL, worker_key = NULL WHERE worker_id = OLD.id;
        DELETE FROM device WHERE worker_name = OLD.id;
      END`)
    }),
}

export default migration
