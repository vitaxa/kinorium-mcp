import argon2 from "argon2";
import { loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";
import { AccountRepository } from "../repositories/account-repository.js";

const config = loadConfig();
const password = process.env.ADMIN_PASSWORD;
if (!password || password.length < 12) throw new Error("Set ADMIN_PASSWORD to at least 12 characters for this one-time command");
const database = openDatabase(config.databasePath);
const repository = new AccountRepository(database.db);
const hash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 65_536, timeCost: 3, parallelism: 1 });
await repository.upsertSingleUser(config.adminUsername, hash);
await database.close();
process.stdout.write(`Administrator ${config.adminUsername} bootstrapped. Remove ADMIN_PASSWORD from the environment.\n`);
