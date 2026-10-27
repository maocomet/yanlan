import { compatibleFetch } from '../src/runtime/openai-compatible/runtime.js';
import type { lookup } from "node:dns";
import { describe, expect, it } from "vitest";
import {
  createPublicLookup,
  normalizePublicBaseUrl,
  isPublicAddress,
} from "../src/network/public-fetch.js";
import { validateHeaders } from "../src/mcp/custom-headers.js";
import { mcpInitialize } from "../src/mcp/client.js";
import { classifyCcEvent } from "../src/cc-worker/events.js";
import { mapCcProtocolEvent } from "../src/cc-worker/server.js";
import { CLAUDE_MODELS } from "../src/routes/v03-models.js";
describe("v0.3 public transports and exact model ids", () => {
  it("rejects local/credential-bearing/non-HTTPS URLs", () => {
    for (const u of [
      "http://api.example.com/v1",
      "https://127.0.0.1",
      "https://[::1]",
      "https://localhost",
      "https://foo.internal",
      "https://a:b@api.example.com",
      "https://api.example.com?token=test",
      "https://api.example.com:8443",
    ])
      expect(() => normalizePublicBaseUrl(u)).toThrow();
    expect(normalizePublicBaseUrl("https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1",
    );
  });
  it("rejects loopback, private, mapped, link-local and reserved DNS answers", () => {
    for (const ip of [
      "127.0.0.1",
      "10.2.3.4",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.1.1",
      "0.0.0.0",
      "::1",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "2001:db8::1",
    ])
      expect(isPublicAddress(ip), ip).toBe(false);
    expect(isPublicAddress("8.8.8.8")).toBe(true);
  });
  it("uses validated DNS answers in single and all-addresses connector modes", () => {
    const fake = ((
      _host: unknown,
      _options: unknown,
      callback: (
        error: Error | null,
        addresses: { address: string; family: number }[],
      ) => void,
    ) =>
      callback(null, [
        { address: "8.8.8.8", family: 4 },
      ])) as unknown as typeof lookup;
    const resolve = createPublicLookup(fake);
    const replies: unknown[][] = [];
    resolve("fixture.example", { all: true }, (...args) => replies.push(args));
    resolve("fixture.example", { family: 4 }, (...args) => replies.push(args));
    expect(replies).toEqual([
      [null, [{ address: "8.8.8.8", family: 4 }]],
      [null, "8.8.8.8", 4],
    ]);
    const blocked = createPublicLookup(((
      _h: unknown,
      _o: unknown,
      cb: (
        error: Error | null,
        addresses: { address: string; family: number }[],
      ) => void,
    ) =>
      cb(null, [
        { address: "8.8.8.8", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ])) as unknown as typeof lookup);
    blocked("fixture.example", { all: true }, (error) =>
      expect(error).toBeInstanceOf(Error),
    );
  });
  it("handles multi-header updates, duplicate case, reserved headers and auth conflicts", () => {
    expect(
      validateHeaders(
        [
          { name: "X-Fixture", value: "one" },
          { name: "Authorization", value: "Bearer synthetic" },
        ],
        "none",
      ),
    ).toEqual({ "x-fixture": "one", authorization: "Bearer synthetic" });
    expect(
      validateHeaders([{ name: "X-Fixture" }], "none", { "x-fixture": "one" }),
    ).toEqual({ "x-fixture": "one" });
    for (const rows of [
      [
        { name: "X-A", value: "1" },
        { name: "x-a", value: "2" },
      ],
      [{ name: "Host", value: "bad" }],
      [{ name: "Mcp-Session-Id", value: "bad" }],
      [{ name: "X-A", value: "bad\r\nInjected: true" }],
    ])
      expect(() => validateHeaders(rows, "none")).toThrow();
    expect(() =>
      validateHeaders([{ name: "Authorization", value: "synthetic" }], "oauth"),
    ).toThrow();
  });
  it("actually transmits custom headers during initialize", async () => {
    let sent: Headers | undefined;
    await mcpInitialize({
      url: "http://fixture.invalid/mcp",
      headers: { "x-fixture": "synthetic-only" },
      fetchImpl: async (_url, init) => {
        sent = new Headers(init?.headers);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              serverInfo: { name: "fixture", version: "1" },
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(sent?.get("x-fixture")).toBe("synthetic-only");
  });
  it("maps only officially public thinking_delta and ignores opaque signatures", () => {
    expect(
      mapCcProtocolEvent(
        classifyCcEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "thinking_delta", thinking: "public fixture" },
          },
        }),
      ),
    ).toEqual([{ type: "reasoning.delta", delta: "public fixture" }]);
    expect(
      mapCcProtocolEvent(
        classifyCcEvent({
          type: "stream_event",
          event: {
            type: "content_block_delta",
            delta: { type: "signature_delta", signature: "opaque" },
          },
        }),
      ),
    ).toEqual([]);
  });
  it('adapts non-streaming text, public reasoning, tool calls and usage without changing model ids',async()=>{
    let body:Record<string,unknown>={};const fetcher=compatibleFetch(async(_url,init)=>{body=JSON.parse(String(init?.body));return Response.json({id:'fixture',choices:[{message:{content:'fixture answer',reasoning_content:'public fixture',tool_calls:[{id:'call1',type:'function',function:{name:'memory_search',arguments:'{}'}}]},finish_reason:'tool_calls'}],usage:{total_tokens:4}});},false);
    const response=await fetcher('https://fixture.example/v1/chat/completions',{method:'POST',body:JSON.stringify({model:'exact-fixture',messages:[{role:'user',content:'fictional file input'}],stream:true,stream_options:{include_usage:true}})});const text=await response.text();expect(body).toEqual({model:'exact-fixture',messages:[{role:'user',content:'fictional file input'}],stream:false});expect(text).toContain('public fixture');expect(text).toContain('"index":0');expect(text).toContain('memory_search');expect(text).toContain('"total_tokens":4');
  });
  it("keeps pinned Claude models distinct and never claims real availability", () => {
    expect(CLAUDE_MODELS.map((m) => m.id)).toEqual([
      "claude-sonnet-4-5-20250929",
      "claude-opus-5-5",
    ]);
    expect(CLAUDE_MODELS.every((m) => m.availability === "unverified")).toBe(
      true,
    );
  });
});
