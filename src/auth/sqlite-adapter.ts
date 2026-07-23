import { errors, type Adapter, type AdapterPayload } from "oidc-provider";
import type { Database } from "better-sqlite3";

interface SqliteOidcAdapterOptions {
  validateClient?: (metadata: Record<string, unknown>) => boolean;
  maxClients?: number;
}

export function createSqliteOidcAdapter(
  sqlite: Database,
  options: SqliteOidcAdapterOptions = {},
): new (name: string) => Adapter {
  return class SqliteOidcAdapter implements Adapter {
    readonly name: string;

    constructor(name: string) {
      this.name = name;
    }

    async upsert(id: string, payload: AdapterPayload, expiresIn: number): Promise<void> {
      if (this.name === "Client") {
        const metadata = payload as Record<string, unknown>;
        if (options.validateClient && !options.validateClient(metadata)) {
          throw new errors.InvalidClientMetadata(
            "redirect_uris must contain only approved ChatGPT connector callbacks and the client must be public",
          );
        }
        const current = sqlite.prepare("SELECT 1 FROM oauth_clients WHERE client_id=?").get(id);
        const clientCount = sqlite.prepare("SELECT count(*) AS count FROM oauth_clients").get() as { count: number };
        if (!current && clientCount.count >= (options.maxClients ?? 10)) {
          throw new errors.InvalidClientMetadata("the registration limit has been reached");
        }
      }

      const expiresAt = expiresIn ? Math.floor(Date.now() / 1000) + expiresIn : null;
      sqlite.prepare(`
        INSERT INTO oauth_records(model, id, payload_json, grant_id, user_code, uid, expires_at, consumed_at)
        VALUES (@model, @id, @payload, @grantId, @userCode, @uid, @expiresAt, NULL)
        ON CONFLICT(model, id) DO UPDATE SET
          payload_json=excluded.payload_json,
          grant_id=excluded.grant_id,
          user_code=excluded.user_code,
          uid=excluded.uid,
          expires_at=excluded.expires_at
      `).run({
        model: this.name,
        id,
        payload: JSON.stringify(payload),
        grantId: typeof payload.grantId === "string" ? payload.grantId : null,
        userCode: typeof payload.userCode === "string" ? payload.userCode : null,
        uid: typeof payload.uid === "string" ? payload.uid : null,
        expiresAt,
      });

      if (this.name === "Client") {
        const metadata = payload as Record<string, unknown>;
        sqlite.prepare(`
          INSERT INTO oauth_clients(client_id, client_name, redirect_uris_json, metadata_json)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(client_id) DO UPDATE SET
            client_name=excluded.client_name,
            redirect_uris_json=excluded.redirect_uris_json,
            metadata_json=excluded.metadata_json
        `).run(
          id,
          typeof metadata.client_name === "string" ? metadata.client_name : null,
          JSON.stringify(metadata.redirect_uris ?? []),
          JSON.stringify(metadata),
        );
      }
    }

    async find(id: string): Promise<AdapterPayload | undefined> {
      return this.findOne("id", id);
    }

    async findByUserCode(userCode: string): Promise<AdapterPayload | undefined> {
      return this.findOne("user_code", userCode);
    }

    async findByUid(uid: string): Promise<AdapterPayload | undefined> {
      return this.findOne("uid", uid);
    }

    async consume(id: string): Promise<void> {
      sqlite.prepare("UPDATE oauth_records SET consumed_at=? WHERE model=? AND id=?")
        .run(Math.floor(Date.now() / 1000), this.name, id);
    }

    async destroy(id: string): Promise<void> {
      sqlite.prepare("DELETE FROM oauth_records WHERE model=? AND id=?").run(this.name, id);
      if (this.name === "Client") sqlite.prepare("DELETE FROM oauth_clients WHERE client_id=?").run(id);
    }

    async revokeByGrantId(grantId: string): Promise<void> {
      sqlite.prepare("DELETE FROM oauth_records WHERE grant_id=?").run(grantId);
    }

    private async findOne(column: "id" | "user_code" | "uid", value: string): Promise<AdapterPayload | undefined> {
      const row = sqlite.prepare(`
        SELECT payload_json, consumed_at FROM oauth_records
        WHERE model=? AND ${column}=? AND (expires_at IS NULL OR expires_at > ?)
      `).get(this.name, value, Math.floor(Date.now() / 1000)) as
        | { payload_json: string; consumed_at: number | null }
        | undefined;
      if (!row) return undefined;
      const payload = JSON.parse(row.payload_json) as AdapterPayload;
      if (row.consumed_at) payload.consumed = row.consumed_at;
      return payload;
    }
  };
}
