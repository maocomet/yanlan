import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Database, DbClient } from "../db/db.js";
import type { SecretStore } from "../secret/SecretStore.js";
import { AppError } from "../errors/AppError.js";
import { requireSession } from "../routes/session-guard.js";
export interface CustomHeader {
  name: string;
  value?: string;
}
const reserved = new Set([
  "host",
  "content-length",
  "content-type",
  "accept",
  "connection",
  "transfer-encoding",
  "upgrade",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "proxy-connection",
  "mcp-protocol-version",
  "mcp-session-id",
  "x-request-id",
  "x-service-id",
  "accept-encoding",
  "te",
  "trailer",
]);
export function validateHeaders(
  raw: unknown,
  authType: string,
  previous: Record<string, string> = {},
): Record<string, string> {
  if (!Array.isArray(raw) || raw.length > 20)
    throw new AppError("validation_error", {
      message: "请求头必须为至多 20 组的数组",
    });
  const out: Record<string, string> = Object.create(null);
  for (const h of raw as CustomHeader[]) {
    if (
      !h ||
      typeof h.name !== "string" ||
      !/^[-!#$%&'*+.^_`|~0-9A-Za-z]{1,100}$/.test(h.name)
    )
      throw new AppError("validation_error", { message: "Header Name 非法" });
    const name = h.name.toLowerCase();
    if (
      name in out ||
      reserved.has(name) ||
      (name === "authorization" && authType !== "none")
    )
      throw new AppError("validation_error", {
        message: "重复、保留请求头或 Authorization 与现有认证冲突",
      });
    const value = h.value === undefined ? previous[name] : h.value;
    if (
      typeof value !== "string" ||
      value.length > 8192 ||
      /[\x00-\x1f\x7f]/.test(value)
    )
      throw new AppError("validation_error", {
        message: "Header Value 缺失或含非法字符",
      });
    out[name] = value;
  }
  return out;
}
export class McpCustomHeaderService {
  constructor(
    private readonly db: Database,
    private readonly secrets: SecretStore,
    private readonly invalidate: (id: string) => void,
  ) {}
  async resolve(id: string): Promise<Record<string, string>> {
    const r = await this.db.execute(
      sql`SELECT h.ciphertext,s.auth_type FROM mcp_headers_v03 h JOIN mcp_server s ON s.id=h.server_id WHERE h.server_id=${id} AND s.enabled=1`,
    );
    if (!r.rows.length) return {};
    const headers = JSON.parse(
      await this.secrets.decrypt(String(r.rows[0]!.ciphertext)),
    ) as Record<string, string>;
    return validateHeaders(
      Object.entries(headers).map(([name, value]) => ({ name, value })),
      String(r.rows[0]!.auth_type),
    );
  }
  async resolveForProbe(id: string): Promise<Record<string, string>> {
    const r = await this.db.execute(
      sql`SELECT h.ciphertext,s.auth_type FROM mcp_headers_v03 h JOIN mcp_server s ON s.id=h.server_id WHERE h.server_id=${id}`,
    );
    if (!r.rows.length) return {};
    const headers = JSON.parse(
      await this.secrets.decrypt(String(r.rows[0]!.ciphertext)),
    ) as Record<string, string>;
    return validateHeaders(
      Object.entries(headers).map(([name, value]) => ({ name, value })),
      String(r.rows[0]!.auth_type),
    );
  }
  async list(id: string, client: DbClient = this.db): Promise<{ name: string; configured: boolean }[]> {
    const r = await client.execute(
      sql`SELECT names FROM mcp_headers_v03 WHERE server_id=${id}`,
    );
    return ((r.rows[0]?.names ?? []) as string[]).map((name) => ({
      name,
      configured: true,
    }));
  }
  async hasAuthorizationHeader(id: string, client: DbClient = this.db): Promise<boolean> {
    const items = await this.list(id, client);
    return items.some((h) => h.name.toLowerCase() === "authorization");
  }
  async saveInTx(
    tx: DbClient,
    id: string,
    authType: string,
    raw: unknown,
  ): Promise<{ names: string[]; hasAuthorizationHeader: boolean }> {
    const existing = await tx.execute(
      sql`SELECT ciphertext FROM mcp_headers_v03 WHERE server_id=${id}`,
    );
    const previous = existing.rows.length
      ? (JSON.parse(
          await this.secrets.decrypt(String(existing.rows[0]!.ciphertext)),
        ) as Record<string, string>)
      : {};
    const headers = validateHeaders(raw, authType, previous);
    const names = Object.keys(headers);
    const encrypted = await this.secrets.encrypt(JSON.stringify(headers));
    await tx.execute(
      sql`INSERT INTO mcp_headers_v03(server_id,ciphertext,names) VALUES(${id},${encrypted},${JSON.stringify(names)}::jsonb) ON CONFLICT(server_id) DO UPDATE SET ciphertext=excluded.ciphertext,names=excluded.names,updated_at=now()`,
    );
    return {
      names,
      hasAuthorizationHeader: names.some((n) => n.toLowerCase() === "authorization"),
    };
  }
  async save(id: string, raw: unknown): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = await tx.execute(
        sql`SELECT auth_type FROM mcp_server WHERE id=${id} FOR UPDATE`,
      );
      if (!r.rows.length)
        throw new AppError("not_found", { message: "MCP Server 不存在" });
      await this.saveInTx(tx, id, String(r.rows[0]!.auth_type), raw);
      await tx.execute(
        sql`UPDATE mcp_server SET status='disconnected',updated_at=now() WHERE id=${id}`,
      );
    });
    this.invalidate(id);
  }
}
export function registerCustomHeaderRoutes(
  app: FastifyInstance,
  service: McpCustomHeaderService,
): void {
  app.get("/api/v1/mcp-servers/:id/headers", async (req) => {
    requireSession(req);
    return { headers: await service.list((req.params as { id: string }).id) };
  });
  app.put("/api/v1/mcp-servers/:id/headers", async (req) => {
    requireSession(req);
    await service.save(
      (req.params as { id: string }).id,
      (req.body as { headers: unknown })?.headers,
    );
    return { headers: await service.list((req.params as { id: string }).id) };
  });
}
