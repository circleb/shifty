import schemaSql from "../schema.sql";
import { hashToken } from "./util";

let ready: Promise<void> | undefined;

/** D1's exec rejects files that start with a comment, so run each statement on its own. */
function statements(sql: string): string[] {
  const withoutLineComments = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return withoutLineComments
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

async function columns(db: D1Database, table: string): Promise<Set<string>> {
  const { results } = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  return new Set(results.map((row) => row.name));
}

async function addColumn(db: D1Database, table: string, definition: string, name: string): Promise<void> {
  const have = await columns(db, table);
  if (!have.has(name)) await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${definition}`).run();
}

async function migrate(db: D1Database): Promise<void> {
  await addColumn(db, "sheets", "admin_token_hash TEXT", "admin_token_hash");
  await addColumn(db, "sheets", "recovery_email TEXT", "recovery_email");
  await addColumn(db, "claims", "cancel_token_hash TEXT", "cancel_token_hash");
  await addColumn(db, "claims", "email_verified INTEGER NOT NULL DEFAULT 0", "email_verified");
  await addColumn(db, "claims", "verify_token_hash TEXT", "verify_token_hash");

  await db.prepare("CREATE INDEX IF NOT EXISTS idx_sheets_admin_hash ON sheets (admin_token_hash)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_sheets_created ON sheets (created_at)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_claims_cancel_hash ON claims (cancel_token_hash)").run();
  await db.prepare("CREATE INDEX IF NOT EXISTS idx_claims_verify_hash ON claims (verify_token_hash)").run();

  const sheets = await db.prepare("SELECT id, admin_token FROM sheets WHERE admin_token_hash IS NULL").all<{ id: string; admin_token: string }>();
  for (const row of sheets.results) {
    const digest = await hashToken(row.admin_token);
    await db.prepare("UPDATE sheets SET admin_token_hash = ?, admin_token = ? WHERE id = ?").bind(digest, digest, row.id).run();
  }

  const claims = await db.prepare("SELECT id, cancel_token FROM claims WHERE cancel_token_hash IS NULL").all<{ id: string; cancel_token: string }>();
  for (const row of claims.results) {
    const digest = await hashToken(row.cancel_token);
    await db.prepare("UPDATE claims SET cancel_token_hash = ?, cancel_token = ? WHERE id = ?").bind(digest, digest, row.id).run();
  }

  // Sign-ups that already stored an email were taken before verification existed. Keep their reminders.
  await db.prepare("UPDATE claims SET email_verified = 1 WHERE email IS NOT NULL AND email_verified = 0 AND verify_token_hash IS NULL").run();
}

/** Creates the tables if this database does not have them yet. Safe to call on every request. */
export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = db
      .batch(statements(schemaSql).map((sql) => db.prepare(sql)))
      .then(() => migrate(db))
      .then(
        () => undefined,
        (err: unknown) => {
          ready = undefined;
          throw err;
        },
      );
  }
  return ready;
}
