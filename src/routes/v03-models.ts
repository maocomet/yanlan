import type { FastifyInstance } from "fastify";
import type { Database } from "../db/db.js";
import {
  ProviderConnectionRepository,
  ProviderModelRepository,
} from "../repository/index.js";
import { AppError } from "../errors/AppError.js";
import { requireSession } from "./session-guard.js";
export const CLAUDE_MODELS = [
  {
    id: "claude-sonnet-4-5-20250929",
    display_name: "Claude Sonnet 4.5",
    availability: "unverified",
    reason: "未对当前账号发起真实模型请求",
    input_modalities: ["text", "image"],
    visible_reasoning: "public_stream_only",
  },
  {
    id: "claude-opus-5-5",
    display_name: "Claude Opus 5.5",
    availability: "unverified",
    reason: "官方型号；需 Claude Code 2.1.280 或更新版本，当前账号尚未真实请求验证",
    input_modalities: ["text", "image"],
    visible_reasoning: "public_stream_only",
  },
] as const;
export function registerV03ModelRoutes(
  app: FastifyInstance,
  db: Database,
): void {
  app.get("/api/v1/claude-code/models", async (req) => {
    requireSession(req);
    return { models: CLAUDE_MODELS };
  });
  app.post(
    "/api/v1/provider-connections/:id/models/manual",
    {
      schema: {
        body: {
          type: "object",
          required: ["model"],
          additionalProperties: false,
          properties: {
            model: { type: "string", minLength: 1, maxLength: 200 },
            display_name: { type: "string", maxLength: 200 },
            supports_tools: { type: "boolean" },
            supports_streaming: { type: "boolean" },
            input_modalities: {
              type: "array",
              items: {
                type: "string",
                enum: ["text", "image", "file", "audio"],
              },
              maxItems: 4,
            },
          },
        },
      },
    },
    async (req) => {
      requireSession(req);
      const id = (req.params as { id: string }).id;
      const conn = await new ProviderConnectionRepository(db).findById(id);
      if (!conn || conn.enabled !== 1 || conn.provider !== "openai-compatible")
        throw new AppError("validation_error", {
          message: "仅允许为启用的兼容 Provider 手动配置模型",
        });
      const body = req.body as {
        model: string;
        display_name?: string;
        supports_tools?: boolean;
        supports_streaming?: boolean;
        input_modalities?: string[];
      };
      if (!body.model.trim())
        throw new AppError("validation_error", { message: "模型 ID 不能为空" });
      await new ProviderModelRepository(db).upsertMany(
        id,
        [
          {
            modelId: body.model.trim(),
            displayName: body.display_name ?? null,
            supportsStreaming: body.supports_streaming ?? true,
            supportsTools: body.supports_tools ?? false,
            inputModalities: body.input_modalities ?? ["text"],
            outputModalities: ["text"],
            rawMetadata: { source: "manual", availability: "unverified" },
          },
        ],
        new Date(),
      );
      return { saved: true, availability: "unverified" };
    },
  );
}
