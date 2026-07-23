import type { Kysely } from "kysely";
import type { DatabaseSchema } from "../db/types.js";
import { newId } from "../shared/ids.js";

export class AccountRepository {
  constructor(private readonly db: Kysely<DatabaseSchema>) {}

  async findByUsername(username: string) {
    return this.db.selectFrom("accounts").selectAll().where("username", "=", username).executeTakeFirst();
  }

  async findById(id: string) {
    return this.db.selectFrom("accounts").selectAll().where("id", "=", id).executeTakeFirst();
  }

  async upsertSingleUser(username: string, passwordHash: string) {
    const existing = await this.findByUsername(username);
    if (existing) {
      await this.db.updateTable("accounts")
        .set({ password_hash: passwordHash, updated_at: new Date().toISOString() })
        .where("id", "=", existing.id)
        .execute();
      return existing.id;
    }
    const id = newId();
    await this.db.insertInto("accounts").values({ id, username, password_hash: passwordHash }).execute();
    await this.db.insertInto("profiles").values({
      id: newId(),
      account_id: id,
      kinorium_user_id: null,
      display_name: null,
      profile_url: null,
      connection_state: "disconnected",
      last_successful_sync_at: null,
    }).execute();
    return id;
  }

  async getSingleProfile() {
    return this.db.selectFrom("profiles").selectAll().limit(1).executeTakeFirst();
  }
}
