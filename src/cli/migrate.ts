import { loadConfig } from "../config.js";
import { openDatabase } from "../db/database.js";

const config = loadConfig();
const database = openDatabase(config.databasePath);
await database.close();
process.stdout.write(`Migrated ${config.databasePath}\n`);
