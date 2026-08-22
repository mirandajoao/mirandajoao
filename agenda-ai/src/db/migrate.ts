import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pool } from "./index.js";

const here = dirname(fileURLToPath(import.meta.url));

export async function migrate(): Promise<void> {
  const sql = readFileSync(join(here, "schema.sql"), "utf8");
  await pool.query(sql);
}

// Permite rodar isolado: npm run migrate
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop()!)) {
  migrate()
    .then(() => {
      console.log("Schema aplicado.");
      return pool.end();
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
