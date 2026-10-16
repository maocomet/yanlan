import pg from "pg";
import { createDb } from "../../dist/db/db.js";
import { createSecretStore } from "../../dist/secret/index.js";
import { ExternalRuntimeConfigRepository } from "../../dist/repository/index.js";
import { ExternalRuntimeSecretService } from "../../dist/external-runtime/index.js";
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  const db = createDb(pool);
  const repository = new ExternalRuntimeConfigRepository(db);
  const service = new ExternalRuntimeSecretService(
    repository,
    createSecretStore(process.env.SECRET_MASTER_KEY),
  );
  const name = "Yanlan v0.3 Claude Code";
  let row = (await repository.listAll()).find((r) => r.name === name);
  if (!row)
    row = await service.create({
      name,
      baseUrl:
        "http+unix://" + encodeURIComponent("/run/yanlan-v03/cc-worker.sock"),
      authToken: process.env.CC_SERVICE_TOKEN,
      capabilities: {
        adapter: "claude-code",
        models: ["claude-sonnet-4-5-20250929", "claude-sonnet-4-6"],
        tools: true,
        images: false,
      },
    });
  await service.testConnection(row.id);
  console.log(
    "Yanlan preview external runtime configured; upstream models remain unverified.",
  );
} finally {
  await pool.end();
}
