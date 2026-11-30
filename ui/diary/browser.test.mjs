import http from "node:http";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
import { makeConnectedServer } from "./serve.mjs";
const checked = [];
const check = (name, value) => {
  assert.ok(value, name);
  checked.push(name);
  console.log("PASS", name);
};
const fixture = () => ({
  agents: [
    {
      id: "a1",
      name: "真实接口测试伙伴",
      status: "active",
      configuration_state: "ready",
    },
    {
      id: "a2",
      name: "独立伙伴二",
      status: "active",
      configuration_state: "ready",
    },
  ],
  profiles: {
    a1: { system_prompt: "数据库接口测试提示词", avatar_emoji: "☾", about: "" },
    a2: { system_prompt: "另一位伙伴", avatar_emoji: "✿", about: "" },
  },
  runtime: {
    a1: {
      runtime_type: "openai-compatible",
      provider_connection_id: "p1",
      model: "fixture-model",
      params: { temperature: 0.6, stream: true, retained: "keep" },
      capabilities: { tools: true },
    },
    a2: {
      runtime_type: "openai-compatible",
      provider_connection_id: "p1",
      model: "fixture-model",
      params: { stream: true },
      capabilities: { tools: true },
    },
  },
  settings: {
    a1: { memory: "off", tools: { memory_query: false } },
    a2: { memory: "off", tools: {} },
  },
  links: { a1: [{ mcp_server_id: "s1", enabled: 1 }], a2: [] },
  conversations: [
    { id: "c1", agent_id: "a1", title: "已有真实格式会话", status: "active" },
    { id: "c2", agent_id: "a2", title: "另一位伙伴的会话", status: "active" },
  ],
  messages: {
    c1: [
      {
        id: "m0",
        role: "assistant",
        content: "旧消息正文",
        reasoning: "已有公开摘要",
        created_at: "2026-10-18T19:00:00Z",
        conversation_seq: 1,
      },
    ],
    c2: [],
  },
  connections: [
    {
      id: "p1",
      name: "测试兼容提供商",
      provider: "openai-compatible",
      enabled: 1,
      base_url: "https://example.com/v1",
    },
  ],
  servers: [
    {
      id: "s1",
      name: "MCP 测试服务器",
      enabled: 1,
      transport: "streamable-http",
      auth_type: "none",
      url: "https://example.com/mcp",
      status: "ok",
    },
  ],
  pref: null,
  generations: new Map(),
  selected: {},
  turnVersions: {},
  agentAvatars: {},
  idempotency: new Map(),
  calls: [],
  headers: [],
  avatars: [],
  me: null,
  memories: [],
});
const data = fixture();
let logged = false,
  next = 1;
let delayNextAgent = false;
const timers = new Set();
function answer(res, status, obj, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(obj));
}
const backend = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://fixture");
  const path = url.pathname.replace("/api/v1", "");
  let body = "";
  for await (const part of req) body += part;
  let input;
  try {
    input = body ? JSON.parse(body) : {};
  } catch {
    input = {};
  }
  if (
    !["GET", "HEAD"].includes(req.method) &&
    req.headers.origin &&
    new URL(req.headers.origin).host !== req.headers.host
  )
    return answer(res, 403, { error: { code: "forbidden" } });
  data.calls.push({
    path,
    method: req.method,
    key: req.headers["idempotency-key"],
    lastEventId: req.headers["last-event-id"],
  });
  if (/^\/agents\/[^/]+\/rotation$/.test(path)) {
    const agentId=path.split('/')[2];data.autoRotation??={};const config=data.autoRotation[agentId]??{auto_enabled:false,binding_revision:1,conversation_id:null,skill_id:null};
    if(req.method==='PUT')data.autoRotation[agentId]={...config,...input};
    return answer(res,200,{config:data.autoRotation[agentId]||config,automatic_v1:true,default_threshold:100000,observation:null,saved_binding:null,skills:[],conversations:[],epoch:null,pending_count:0});
  }
  if (path === "/auth/login") {
    logged = true;
    return answer(
      res,
      200,
      { authenticated: true },
      {
        "set-cookie":
          "yanlan_session=fixture-only; HttpOnly; SameSite=Strict; Path=/",
      },
    );
  }
  if (path === "/auth/status")
    return answer(res, 200, { setup_required: false });
  if (!logged || !req.headers.cookie?.includes("yanlan_session="))
    return answer(res, 401, {
      error: {
        code: "session_invalid",
        technical_details: { private: "never show" },
      },
    });
  if (path === "/auth/refresh")
    return answer(res, 200, { authenticated: true });
  if (path === "/auth/session")
    return answer(res, 200, {
      authenticated: true,
      device_id: "fixture-device",
    });
  if (path === "/auth/logout") {
    logged = false;
    return answer(res, 200, {});
  }
  if(path==="/function-models" && req.method==="GET")return answer(res,200,{selection:null,version:0,connections:[]});
  // Current shared UI loads these read-only preferences after the existing auth guard.
  if(path==='/function-models/stt' && req.method==='GET')return answer(res,200,{selection:null,version:0});
  if(/^\/agents\/[^/]+\/voice$/.test(path) && req.method==='GET')return answer(res,200,{connection_id:null,voice_id:'',version:0});
  if(/^\/messages\/[^/]+\/voice$/.test(path) && req.method==='GET')return answer(res,200,{segments:[]});
  const recallRoute=path.match(/^\/conversations\/([^/]+)\/generations\/([^/]+)\/memory-snapshot$/);
  if(recallRoute){
    const g=data.generations.get(recallRoute[2]);if(!g||g.cid!==recallRoute[1])return answer(res,404,{error:{code:'not_found'}});
    const memory=g.userContent==='paper-ui-no-reason'?{status:'disabled',items:[]}:{status:'available',items:[
      {title:'虚构固定资料',section:'AI_PROFILE',policy:'ALWAYS'},
      {title:'虚构海边事件',section:'DAILY',policy:'RECALL'},
    ],truncated:false};
    return answer(res,200,{generation_id:g.id,conversation_id:g.cid,agent_id:data.conversations.find(c=>c.id===g.cid).agent_id,memory});
  }
  if (path === "/attachments/limits") return answer(res,200,{limits:{max_file_bytes:64*1024*1024,max_image_pixels:120000000}});
  if (path === "/me/usage/today")
    return answer(res, 200, { usage: { seconds: 125, timezone: "UTC" } });
  if (path === "/me/usage/heartbeat")
    return answer(res, 200, { recorded: true });
  if (path === "/me/preferences") {
    if (req.method === "PUT") {
      // Simulate an edge stripping If-Match. Match the real route's body-version fallback.
      if (data.pref && input.version !== data.pref.version)
        return answer(res, 409, { error: { code: "version_conflict" } });
      const merge = (a, b) => {
        for (const [k, v] of Object.entries(b)) {
          if (v && typeof v === "object" && !Array.isArray(v))
            a[k] = merge(a[k] && typeof a[k] === "object" ? a[k] : {}, v);
          else a[k] = v;
        }
        return a;
      };
      data.pref = {
        version: (data.pref?.version || 0) + 1,
        data: merge(data.pref?.data || {}, input.data),
      };
    }
    return answer(res, 200, { preferences: data.pref });
  }
  if (path === "/agents" && req.method === "GET")
    return answer(res, 200, { agents: data.agents, next_cursor: null });
  if (path === "/agents" && req.method === "POST") {
    const id = "a" + (data.agents.length + 1),
      agent = {
        id,
        name: input.name,
        status: "active",
        configuration_state: "pending",
      };
    data.agents.push(agent);
    data.profiles[id] = { system_prompt: "", about: "", avatar_emoji: "" };
    data.settings[id] = { memory: "off", tools: {} };
    data.links[id] = [];
    return answer(res, 201, { agent, profile: data.profiles[id] });
  }
  let m = path.match(/^\/agents\/([^/]+)(.*)$/);
  if (m) {
    const [, id, suffix] = m,
      p = data.agents.find((a) => a.id === id);
    if (!p) return answer(res, 404, { error: { code: "not_found" } });
    if (!suffix && req.method === "DELETE") {
      if(input.confirmation!==id)return answer(res,400,{});
      data.agents=data.agents.filter(a=>a.id!==id);
      const ids=data.conversations.filter(c=>c.agent_id===id).map(c=>c.id);
      data.conversations=data.conversations.filter(c=>c.agent_id!==id);
      for(const cid of ids)delete data.messages[cid];
      return answer(res,204,{});
    }
    if (!suffix) {
      if (id === "a1" && req.method === "GET" && delayNextAgent) {
        delayNextAgent = false;
        await new Promise((r) => setTimeout(r, 400));
      }
      if (req.method === "PATCH") Object.assign(p, input);
      return answer(res, 200, {
        agent: p,
        profile: data.profiles[id],
        runtime_config: data.runtime[id] || null,
      });
    }
    if (suffix === "/profile") {
      Object.assign(data.profiles[id], input);
      return answer(res, 200, { profile: data.profiles[id] });
    }
    if (suffix === "/runtime") {
      data.runtime[id] = { ...input };
      return answer(res, 200, { runtime_config: data.runtime[id] });
    }
    if (suffix === "/configuration/complete") {
      p.configuration_state = "ready";
      return answer(res, 200, { agent: p });
    }
    if (suffix === "/settings") {
      if (req.method === "PUT") data.settings[id] = input;
      return answer(res, 200, { settings: data.settings[id] });
    }
    if (suffix === "/avatar") {
      if (req.method === "PUT")
        data.agentAvatars[id] = { avatar_asset_id: input.avatar_asset_id };
      return answer(res, 200, { avatar: data.agentAvatars[id] || null });
    }
    if (suffix === "/tool-catalog")
      return answer(res, 200, {
        tools: [
          {
            name: "web_search",
            kind: "builtin",
            available: true,
            effective: data.settings[id].tools.web_search !== false,
          },
          { name: "set_my_avatar", kind: "builtin", available: true },
          {
            name: "memory_query",
            kind: "builtin",
            available: data.settings[id].memory === "managed",
          },
          { name: "read_notes", kind: "mcp", server_id: "s1", available: true },
          {
            name: "blocked_name",
            kind: "mcp",
            server_id: "s1",
            available: false,
            unavailable_reason: "工具名称冲突",
          },
        ],
      });
    if (suffix === "/mcp-links")
      return answer(res, 200, { mcp_links: data.links[id] });
    if (suffix === "/mcp-links/s1") {
      data.links[id] = [{ mcp_server_id: "s1", enabled: input.enabled }];
      return answer(res, 200, { mcp_link: data.links[id][0] });
    }
    if(suffix==='/memory-relations')return answer(res,200,{relations:[]});
    if(suffix==='/memory-proposals')return answer(res,200,{proposals:data.fixtureProposals||[]});
    const decision=suffix.match(/^\/memory-proposals\/([^/]+)\/(confirm|reject)$/);
    if(decision&&req.method==='POST'){
      const proposal=(data.fixtureProposals||[]).find(p=>p.id===decision[1]);
      if(decision[2]==='confirm'&&proposal){const m=data.memories.find(m=>m.id===proposal.before_state.request.id);m.content=proposal.before_state.request.new_content;m.version++;}
      data.fixtureProposals=(data.fixtureProposals||[]).filter(p=>p.id!==decision[1]);return answer(res,200,{decided:true});
    }
    const history=suffix.match(/^\/memories\/([^/]+)\/history$/);
    if(history){const memory=data.memories.find(m=>m.id===history[1]);const all=data.fixtureHistory||[],start=url.searchParams.get('before')?all.findIndex(h=>h.id===url.searchParams.get('before'))+1:0;
      return answer(res,200,{current_version:memory.version,items:all.slice(start,start+10),next_cursor:all.length>start+10?all[start+9].id:null});}
    const restore=suffix.match(/^\/memories\/([^/]+)\/restore$/);
    if(restore&&req.method==='POST'){const memory=data.memories.find(m=>m.id===restore[1]);if(input.expected_version!==memory.version)return answer(res,409,{error:{code:'conflict'}});
      const h=data.fixtureHistory.find(h=>h.id===input.history_id);memory.content=h[input.side].content;memory.version++;data.fixtureRestoreRequest=input;return answer(res,200,{memory});}
    if (suffix === "/memories" || suffix === "/memories/anchors")
      return answer(res, 200, { memories: data.memories });
    if (suffix === "/memories/create") {
      const memory = {
        id: "memory" + next++,
        agent_id: id,
        type: "LINK",
        section: input.section,
        title: input.title,
        content: input.content,
        keywords: input.keywords || [],
        read_policy: input.read_policy || "MANUAL",
        fixed_slot: null,
      };
      data.memories.push(memory);
      return answer(res, 200, { memory });
    }
    if (suffix.startsWith("/social/")) return answer(res, 200, { result: [] });
    if (suffix.startsWith("/memories/"))
      return answer(res, 200, {
        memory: data.memories.find((x) => x.id === suffix.split("/").at(-1)),
      });
  }
  if (path === "/avatar-assets") {
    if (req.method === "POST") {
      const a = { id: "av" + next++, original_name: input.original_name };
      data.avatars.push(a);
      return answer(res, 201, { avatar_asset: a });
    }
    return answer(res, 200, { avatar_assets: data.avatars, next_cursor: null });
  }
  if (path === "/me/avatar") {
    if (req.method === "PUT")
      data.me = { avatar_asset_id: input.avatar_asset_id };
    return answer(res, 200, { avatar: data.me });
  }
  if (path === "/provider-connections")
    return answer(res, 200, { provider_connections: data.connections });
  if (path === "/provider-connections/p1" && req.method === "PATCH") {
    Object.assign(data.connections[0], input);
    return answer(res, 200, { provider_connection: data.connections[0] });
  }
  if (
    path === "/provider-connections/p1/models/manual" &&
    req.method === "POST"
  ) {
    data.manualModel = input;
    return answer(res, 201, { model: input });
  }
  if (path === "/external-runtimes")
    return answer(res, 200, { external_runtimes: [] });
  if (path === "/claude-code/models")
    return answer(res, 200, {
      models: [
        {
          id: "claude-sonnet-4-5-20250929",
          display_name: "Claude Sonnet 4.5",
          availability: "unverified",
        },
        {
          id: "claude-opus-5-5",
          display_name: "Claude Opus 5.5",
          availability: "unverified",
        },
      ],
    });
  if (
    path === "/provider-connections/p1/models" ||
    path === "/provider-connections/p1/models:refresh"
  )
    return answer(res, 200, {
      models: [
        { id: "fixture-model", display_name: "接口模型", available: true },
        { id: "second-model", display_name: "第二个接口模型", available: true },
        { id: "disabled-model", available: false },
      ],
      next_cursor: null,
    });
  if(path==='/attachments/storage'){
    data.fixtureStorageFiles ??= [{id:'storage-unused',original_name:'fictional.png',size_bytes:74*1024,referenced:false,can_delete:true,status:'ready'},{id:'storage-linked',original_name:'linked-fictional.txt',size_bytes:300*1024,referenced:true,can_delete:false,status:'ready'}];
    return answer(res,200,{storage:{used_bytes:data.fixtureStorageFiles.reduce((a,f)=>a+f.size_bytes,0),total_bytes:2147483648,max_file_bytes:67108864,next_cursor:null},files:data.fixtureStorageFiles});
  }
  if(path==='/attachments/storage-unused' && req.method==='DELETE'){data.fixtureStorageFiles=data.fixtureStorageFiles.filter(f=>f.id!=='storage-unused');return answer(res,204,{});}
  if (
    path === "/mcp-servers/s1/test" ||
    path === "/provider-connections/p1/test"
  )
    return answer(res, 200, { test: { status: "error" } });
  if (path === "/mcp-servers/s1/tools/refresh")
    return answer(res, 200, { refresh: { status: "error", tool_count: -1 } });
  if (path === "/mcp-servers/s1/oauth/discover") return answer(res,200,{discovery:{state:data.fixtureOAuthDiscovery || 'oauth',can_authorize:!data.fixtureOAuthDiscovery || data.fixtureOAuthDiscovery==='oauth',callback_configured:true,message:'Fictional authentication observation'}});
  if (path === "/mcp-servers/s1/oauth/status") return answer(res,200,{authorization:{connected:!!data.fixtureOAuthConnected,needs_authorization:!data.fixtureOAuthConnected}});
  if (path === "/mcp-servers/s1/oauth/configure") { data.servers[0].auth_type='oauth';return answer(res,200,{authorization:{needs_authorization:true}}); }
  if (path === "/mcp-servers/s1/oauth/start") return answer(res,200,{authorization:{url:'https://oauth.fixture.example/authorize?state=fictional-only'}});
  if (path === "/mcp-servers/oauth-meta") {
    return answer(res, 200, { redirect_uri: "https://oauth.fixture.example/callback", callback_configured: true });
  }
  if (path === "/mcp-servers/s1/oauth/config") {
    return answer(res, 200, { oauth_config: { configured: false, mode: "none", provider_profile: "generic", client_id: null, has_client_secret: false, scopes: [], redirect_uri: "https://oauth.fixture.example/callback", callback_configured: true } });
  }
  if (path === "/mcp-servers/s1/config" && req.method === "PUT") {
    if (input.name !== undefined) data.servers[0].name = input.name;
    if (input.url !== undefined) data.servers[0].url = input.url;
    if (Array.isArray(input.headers)) {
      data.headers = input.headers.map((h) => ({
        ...h,
        value:
          h.value ??
          data.headers.find((old) => old.name.toLowerCase() === h.name.toLowerCase())?.value,
      }));
    }
    return answer(res, 200, {
      mcp_server: data.servers[0],
      headers: data.headers.map((h) => ({ name: h.name, configured: true })),
    });
  }
  if (path === "/mcp-servers/s1" && req.method === "PATCH") {
    Object.assign(data.servers[0], input);
    return answer(res, 200, { mcp_server: data.servers[0] });
  }
  if (path === "/mcp-servers") {
    if (req.method === "POST") {
      const server = { id: "s" + next++, ...input, status: "pending" };
      data.servers.push(server);
      return answer(res, 201, { mcp_server: server });
    }
    return answer(res, 200, { mcp_servers: data.servers });
  }
  if (
    /^\/mcp-servers\/s[0-9]+\/headers$/.test(path) &&
    path !== "/mcp-servers/s1/headers"
  )
    return answer(res, 200, { headers: [] });
  if (path === "/mcp-servers/s1/headers") {
    if (req.method === "PUT")
      data.headers = input.headers.map((h) => ({
        ...h,
        value:
          h.value ??
          data.headers.find(
            (old) => old.name.toLowerCase() === h.name.toLowerCase(),
          )?.value,
      }));
    return answer(res, 200, {
      headers: data.headers.map((h) => ({ name: h.name, configured: true })),
    });
  }
  if (path === "/conversations" && req.method === "GET")
    return answer(res, 200, {
      conversations: data.conversations.filter(
        (c) => c.agent_id === url.searchParams.get("agent_id"),
      ),
      next_cursor: null,
    });
  if (path === "/conversations" && req.method === "POST") {
    const conversation = {
      id: "c" + next++,
      agent_id: input.agent_id,
      title: input.title,
      status: "active",
    };
    data.conversations.push(conversation);
    data.messages[conversation.id] = [];
    return answer(res, 201, { conversation });
  }
  const purgeMatch=path.match(/^\/conversations\/([^/]+)\/permanent$/);
  if(purgeMatch && req.method==='DELETE') { const id=purgeMatch[1];if(input.confirmation!==id)return answer(res,400,{});data.conversations=data.conversations.filter(c=>c.id!==id);delete data.messages[id];res.writeHead(204);return res.end(); }
  m = path.match(/^\/conversations\/([^/]+)\/generation-state$/);
  if (m) {
    const active = [...data.generations.values()].find(g => g.cid === m[1] && ["pending","running","streaming"].includes(g.status));
    return answer(res,200,{active_generation:active ? {generation_id:active.id,status:active.status} : null});
  }
  m = path.match(/^\/conversations\/([^/]+)\/last-turn(?:\/(select))?$/);
  if (m) {
    const cid = m[1],
      user = data.messages[cid].filter((x) => x.role === "user").at(-1);
    const versions = [...data.generations.values()].filter(
      (g) => g.cid === cid && g.messageId === user?.id,
    );
    if (m[2] === "select") {
      if (input.expected_version !== (data.turnVersions[user.id] || 0))
        return answer(res, 409, { error: { code: "version_conflict" } });
      const target = versions.find((g) => g.id === input.generation_id);
      user.content = target.userContent;
      data.selected[user.id] = target.id;
      data.turnVersions[user.id]++;
      return answer(res, 200, { selected_generation_id: target.id });
    }
    return answer(res, 200, {
      supported: true,
      message_id: user?.id || null,
      content: user?.content || "",
      version: data.turnVersions[user?.id] || 0,
      selected_generation_id: data.selected[user?.id] || null,
      versions: versions.map((g) => ({
        generation_id: g.id,
        status: g.status,
        user_content: g.userContent,
        output_message_ids: [g.output.id],
      })),
      hidden_message_ids: [...data.generations.values()]
        .filter((g) => g.cid === cid && data.selected[g.messageId] !== g.id)
        .map((g) => g.output.id),
    });
  }
  m = path.match(/^\/conversations\/([^/]+)\/messages\/([^/]+)\/cancel-send$/);
  if (m && req.method === "POST") {
    if (data.cancelSendFailures > 0) {
      data.cancelSendFailures--;
      return answer(res, 503, { error: { code: "provider_error", user_message: "虚构取消回执中断" } });
    }
    const message = data.messages[m[1]].find(v => v.id === m[2]);
    if (!message) return answer(res, 404, {});
    message.source_event = { kind: "user_send_cancelled" };
    return answer(res, 200, { cancelled: true });
  }
  m = path.match(/^\/conversations\/([^/]+)\/messages$/);
  if (m) {
    const cid = m[1];
    if (req.method === "GET")
      return answer(res, 200, {
        messages: [...data.messages[cid]].reverse(),
        next_cursor: null,
      });
    const key = "message:" + req.headers["idempotency-key"];
    if (data.idempotency.has(key))
      return answer(res, 201, { message: data.idempotency.get(key) });
    const message = {
      id: "m" + next++,
      role: "user",
      content: input.content,
      created_at: "2026-10-18T20:23:00Z",
      conversation_seq: data.messages[cid].length + 1,
    };
    data.messages[cid].push(message);
    data.idempotency.set(key, message);
    if (input.content === "cancel-before-generation") {
      const t = setTimeout(() => answer(res, 201, { message }), 300);
      timers.add(t);
      return;
    }
    return answer(res, 201, { message });
  }
  m = path.match(
    /^\/conversations\/([^/]+)\/(?:generations|last-turn\/generate)$/,
  );
  if (m) {
    const cid = m[1],
      key = "gen:" + req.headers["idempotency-key"];
    if (data.idempotency.has(key))
      return answer(res, 202, {
        generation: { generation_id: data.idempotency.get(key) },
      });
    if (path.endsWith("/last-turn/generate")) {
      if (input.content === "fixture-fail-edit")
        return answer(res, 422, {
          error: { code: "validation_error", user_message: "虚构的保存失败" },
        });
      const user = data.messages[cid].filter((x) => x.role === "user").at(-1);
      if (
        user.id !== input.message_id ||
        input.expected_content !== user.content ||
        input.expected_version !== (data.turnVersions[user.id] || 0)
      )
        return answer(res, 409, { error: { code: "version_conflict" } });
      for (const g of data.generations.values())
        if (g.cid === cid && g.status === "running") {
          g.status = "aborted";
          g.push("generation.aborted", {});
        }
      if (input.content !== undefined) user.content = input.content;
      input.message_ids = [user.id];
    }
    const id = "g" + next++,
      output = {
        id: "out" + next++,
        role: "assistant",
        content: "",
        reasoning: "",
        created_at: "2026-10-18T20:23:10Z",
        conversation_seq: data.messages[cid].length + 1,
      },
      g = {
        id,
        cid,
        status: "running",
        events: [],
        output,
        messageId: input.message_ids[0],
        userContent: data.messages[cid].find(
          (x) => x.id === input.message_ids[0],
        ).content,
      };
    data.selected[g.messageId] = id;
    data.turnVersions[g.messageId] = (data.turnVersions[g.messageId] || 0) + 1;
    output.generation_id=id;
    output.usage={input_tokens:60000,output_tokens:101,cache_read_tokens:59900,accuracy:"official"};
    data.messages[cid].push(output);
    data.generations.set(id, g);
    data.idempotency.set(key, id);
    let sequence = 0;
    g.push = (type, payload) => {
      const event = {
        seq: ++sequence,
        type,
        payload: { generation_id: id, ...payload },
      };
      g.events.push(event);
      g.sinks?.forEach((s) => s(event));
    };
    g.push("message.started", { message_id: output.id });
    if (g.userContent === "paper-ui-long-stream") {
      const steps = [
        ["reasoning.delta", "公开摘要第一段。\n\n"],
        [
          "reasoning.delta",
          Array.from(
            { length: 45 },
            (_, i) => "公开摘要 " + i + "：认真查看。",
          ).join("\n"),
        ],
        [
          "text.delta",
          Array.from(
            { length: 28 },
            (_, i) => "第" + i + "段中文正文，随真实 chunk 到达。\n\n",
          ).join(""),
        ],
        ["reasoning.delta", "\n这是正文之后继续收到的公开摘要。"],
        ["text.delta", "\n\n```js\nconst answer = 42;"],
        ["text.delta", "\n```\n\n最后一行。"],
      ];
      steps.forEach(([type, delta], i) => {
        const t = setTimeout(
          () => {
            if (g.status !== "running") return;
            if (type === "reasoning.delta") output.reasoning += delta;
            else output.content += delta;
            g.push(type, { message_id: output.id, delta });
            if (i === steps.length - 1) {
              g.status = "completed";
              g.push("generation.completed", {});
            }
          },
          1300 * (i + 1),
        );
        timers.add(t);
      });
      return answer(res, 202, { generation: { generation_id: id } });
    }
    if (g.userContent === "paper-ui-error") {
      const t = setTimeout(() => {
        g.status = "failed";
        g.push("generation.error", {});
      }, 700);
      timers.add(t);
      return answer(res, 202, { generation: { generation_id: id } });
    }
    const slow =
      input.message_ids &&
      data.messages[cid].find((x) => x.id === input.message_ids[0])?.content ===
        "slow-reply";
    const chunks = ["这是", "真实协议", "的模拟回复"];
    chunks.forEach((chunk, i) => {
      const t = setTimeout(
        () => {
          if (g.status !== "running") return;
          output.content += chunk;
          g.push("text.delta", { message_id: output.id, delta: chunk });
          if (i === 0 && g.userContent !== "paper-ui-no-reason") {
            output.reasoning = "接口提供的公开摘要";
            g.push("reasoning.delta", {
              message_id: output.id,
              delta: output.reasoning,
            });
          }
          if (i === 2) {
            g.status = "completed";
            g.push("generation.completed", {});
          }
        },
        (g.userContent === "edit-while-running-fixture"
          ? 10000
          : g.userContent === "slow-handshake-fixture" ? 5000
          : slow
            ? 1000
            : 200) *
          (i + 1),
      );
      timers.add(t);
    });
    return answer(res, 202, { generation: { generation_id: id } });
  }
  m = path.match(/^\/generations\/([^/]+)(.*)$/);
  if (m) {
    const g = data.generations.get(m[1]);
    if (!g) return answer(res, 404, { error: { code: "not_found" } });
    if (!m[2])
      return answer(res, 200, {
        generation: { generation_id: g.id, status: g.status, trigger_messages: [{message_id:g.messageId}], error: null, usage:{input_tokens:60000,output_tokens:101,cache_read_tokens:59900,accuracy:"official"} },
      });
    if (m[2] === "/abort") {
      g.status = "aborted";
      g.push("generation.aborted", {});
      return answer(res, 200, { generation: { status: g.status } });
    }
    if (m[2] === '/events') {
      const after=Number(url.searchParams.get('after_seq') || 0),limit=Number(url.searchParams.get('limit') || 100);
      const all=g.events.filter(e=>e.seq>after),events=all.slice(0,limit);
      return answer(res,200,{generation_id:g.id,status:g.status,events:events.map(e=>({seq:e.seq,type:e.type,payload:e.payload})),last_seq:events.at(-1)?.seq || after,has_more:all.length>limit});
    }
    if (m[2] === "/stream") {
      if (g.userContent === "stalled-handshake-fixture") return;
      if (g.userContent === "slow-handshake-fixture" && !req.headers["last-event-id"])
        await new Promise(resolve => setTimeout(resolve, 4500));
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      let after = Number(req.headers["last-event-id"] || 0);
      const send = (e) => {
        if (res.writableEnded || res.destroyed || e.seq <= after) return;
        after = e.seq;
        const bytes = Buffer.from(
          `id: ${e.seq}\nevent: ${e.type}\ndata: ${JSON.stringify(e.payload)}\n\n`,
        );
        res.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
        res.write(bytes.subarray(Math.floor(bytes.length / 2)));
        if (
          ((g.userContent === "paper-ui-long-stream" && e.type === "reasoning.delta") ||
           (g.userContent === "slow-handshake-fixture" && e.type === "text.delta")) &&
          !g.droppedOnce
        ) {
          g.droppedOnce = true;
          res.end();
        }
        if (e.type.startsWith("generation.")) res.end();
      };
      g.events.forEach(send);
      g.sinks ??= new Set();
      g.sinks.add(send);
      res.on("close", () => g.sinks.delete(send));
      return;
    }
  }
  return answer(res, 404, {
    error: { code: "not_found", user_message: "Fixture route missing" },
  });
});
await new Promise((r) => backend.listen(0, "127.0.0.1", r));
const server = makeConnectedServer({ backendPort: backend.address().port });
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch({
  headless: true,
});
async function checkBrowser() {
  const touchAudit = process.env.YANLAN_TOUCH_AUDIT === "1";
  const p = await browser.newPage({ viewport: { width: 390, height: 844 },
    ...(touchAudit ? { hasTouch: true, isMobile: true } : {}) }),
    errors = [];
  const touchActions = [];
  if (touchAudit) {
    await p.exposeFunction("__yanlanRecordTouch", action => touchActions.push(action));
    // Use real touchscreen taps for ordinary actions, rather than desktop clicks
    // merely rendered into a narrow viewport. Preserve explicit context-menu tests.
    const locatorPrototype = Object.getPrototypeOf(p.locator("body"));
    const click = locatorPrototype.click;
    locatorPrototype.click = function(options = {}) {
      return options.button && options.button !== "left"
        ? click.call(this, options) : this.tap(options);
    };
    await p.addInitScript(() => {
      document.addEventListener("click", e => {
        const b = e.target.closest("button,[data-action]");
        if (b) void window.__yanlanRecordTouch({action:b.dataset.action || b.type || "button", trusted:e.isTrusted});
      }, true);
    });
  }
  p.setDefaultTimeout(15000);
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("dialog", (d) => d.accept());
  // Keep the freely draggable pet in a known corner, away from reply controls.
  await p.addInitScript(() => localStorage.setItem("yanlan.diary.live.spark.v1", JSON.stringify({x:8,y:90})));
  await p.goto(base);
  // The opening animation is a dismissible overlay; exercise the normal skip
  // before interacting with the login form underneath it.
  if (await p.locator('#yl-splash').count()) {
    await p.locator('#yl-splash').click();
    await p.locator('#yl-splash').waitFor({state:'detached'});
  }
  await p.locator("#live-login").waitFor();
  check(
    "live entry requires login",
    await p.getByRole("heading", { name: "回到小屋" }).isVisible(),
  );
  await p.locator("[name=username]").fill("fixture-user");
  await p.locator("[name=password]").fill("fixture-password");
  await p.locator("#live-login button").click();
  await p.locator(".conversation").waitFor();
  check(
    "diary font preserved without legacy global CSS",
    await p.evaluate(() =>
      getComputedStyle(document.body).fontFamily.includes("LXGW WenKai"),
    ),
  );
  check(
    "connected entry does not load legacy workbench or global theme",
    await p.evaluate(
      () =>
        ![
          ...document.querySelectorAll("script[src],link[rel=stylesheet]"),
        ].some((n) => /legacy|constellation|manage\.js/.test(n.src || n.href)),
    ),
  );
  check(
    "loads backend messages instead of sample records",
    (await p.locator(".message-text").first().innerText()).includes(
      "旧消息正文",
    ) && !(await p.locator("body").innerText()).includes("窗边还留着一点月光"),
  );
  check('historical assistant without generation usage still shows its real timestamp',await p.locator('[data-message=m0] .reply-time').count()===1 && await p.locator('[data-message=m0] .reply-usage').count()===0);
  check(
    "live state never stores credentials or mock records",
    await p.evaluate(
      () =>
        !localStorage.getItem("yanlan.diary.prototype.v1") &&
        !JSON.stringify(localStorage).includes("fixture-password"),
    ),
  );
  check(
    "same-origin proxy preserves CSRF rejection semantics",
    await p.evaluate(async () => {
      const r = await fetch("/api/v1/auth/session");
      return r.status === 200;
    }),
  );
  const csrf = await fetch(base + "/api/v1/agents", {
    method: "POST",
    headers: {
      Origin: "https://cross-site.invalid",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name: "must-not-create" }),
  });
  check(
    "proxy retains Origin and Host for backend CSRF guard",
    csrf.status === 403 && data.agents.length === 2,
  );
  const denied = await fetch(base + "/../../.env");
  check(
    "connected server refuses arbitrary filesystem paths",
    denied.status === 404,
  );
  const click = async (a) =>
    p.locator(`#app [data-action="${a}"]`).first().click();
  const nav = async (id) => {
    if (!(await p.locator(".home-carousel").count())) await click("home");
    if (id === "home") return;
    await p.locator(".home-carousel").evaluate((el, id) => {
      const b = el.querySelector(`[data-shortcut=${id}]`);
      el.scrollTo({
        left: ([...el.children].indexOf(b) * el.clientWidth) / 3,
        behavior: "instant",
      });
    }, id);
    await p.waitForFunction(
      (id) =>
        document
          .querySelector(`[data-shortcut=${id}]`)
          .getAttribute("aria-current") === "true",
      id,
    );
    await p.waitForTimeout(250);
    await p.locator(`[data-shortcut=${id}]`).click();
  };
  if (process.argv.includes('--stream-handshake')) {
    const history = data.messages.c1;
    for (let i = 0; i < 160; i++) {
      history.push({ ...history[0], id:'history-' + i, conversation_seq:history.length + 1 });
    }
    let historyPages = 0;
    await p.route('**/conversations/c1/messages?**', route => {
      const url = new URL(route.request().url());
      assert.equal(url.searchParams.has('cursor'), false, 'streaming must not request older pages');
      const limit = Number(url.searchParams.get('limit') || 50);
      if (limit > 1) historyPages++;
      return route.fulfill({json:{messages:history.slice(-limit).reverse(), next_cursor:'fictional-older-page'}});
    });
    await p.reload();
    await p.locator('#yl-splash').waitFor({state:'detached'});
    await p.locator('.load-older-trigger').waitFor();
    const pagesBeforeSend = historyPages;
    const start = data.calls.length;
    const composer = p.getByLabel('消息', {exact:true});
    await composer.fill('slow-handshake-fixture');
    await click('send');
    const reply = p.locator('.message.assistant .message-text').last();
    await p.waitForFunction(() => document.querySelector('.message.assistant:last-of-type .message-text')?.textContent.trim() === '这是');
    const calls = data.calls.slice(start);
    const stream = calls.find(c => c.path.endsWith('/stream'));
    check('slow handshake paints a partial reply before completion', !!stream &&
      [...data.generations.values()].at(-1).status === 'running');
    check('no snapshot, history fetch or polling delays first text', historyPages === pagesBeforeSend &&
      !calls.slice(0, calls.indexOf(stream)).some(c => /\/generations\/[^/]+$/.test(c.path)) &&
      !calls.some(c => c.method === 'GET' && /\/(messages|events)$/.test(c.path)));
    await p.waitForFunction(() => document.querySelector('.message.assistant:last-of-type .message-text')?.textContent.trim() === '这是真实协议');
    check('interrupted stream resumes at its last received sequence',
      data.calls.some(c => c.path === stream.path && Number(c.lastEventId) > 0));
    await p.locator('.composer [data-action=more]').waitFor();
    check('replayed and live text arrive once', (await reply.innerText()).trim() === '这是真实协议的模拟回复');
    await composer.fill('stalled-handshake-fixture');
    await click('send');
    await p.locator('.composer [data-action=more]').waitFor({timeout:35000});
    check('a silent stream recovers the same reply through event polling',
      data.calls.some(c => c.path.endsWith('/events')) && data.generations.size === 2 &&
      (await reply.innerText()).trim() === '这是真实协议的模拟回复');
    check('no browser errors', errors.length === 0);
    return;
  }
  if (process.argv.includes('--send-confirmation')) {
    for (const runtime of ['external', 'openai-compatible']) {
      data.runtime.a1.runtime_type = runtime;
      await p.reload();
      await p.locator('#yl-splash').waitFor({state:'detached'});
      const composer = p.getByLabel('消息', {exact:true});
      const before = data.generations.size;
      const draft = 'second-' + runtime;
      let posts = 0, release;
      const hold = new Promise(resolve => { release = resolve; });
      await p.route('**/conversations/*/generations', async route => {
        if (++posts !== 1) return route.fallback();
        await route.fetch();
        await hold;
        return route.abort();
      });
      await composer.fill('first-' + runtime);
      await click('send');
      await waitUntil(() => data.generations.size === before + 1);
      await composer.fill(draft);
      if (runtime === 'external') {
        await p.waitForTimeout(30500);
        check('slow generation still has its original request after 30 seconds',
          posts === 1 && await p.getByLabel('停止生成', {exact:true}).isVisible());
      }
      await waitUntil(() => [...data.generations.values()].at(-1).status === 'completed');
      release();
      await p.getByRole('button',{name:'重试本轮回复'}).waitFor();
      if (runtime === 'external') {
        await p.waitForFunction(() => !sessionStorage.getItem('yanlan.diary.live.pending.v1'));
      }
      await p.getByLabel('发送消息',{exact:true}).waitFor();
      check('next draft survives a lost receipt on ' + runtime, await composer.inputValue() === draft);
      await click('send');
      await waitUntil(() => data.generations.size === before + 2);
      await p.locator('.composer [data-action=more]').waitFor();
      check('one click sends the next draft exactly once on ' + runtime, posts === 2 &&
        data.messages.c1.filter(m => m.content === draft).length === 1);
      await p.unroute('**/conversations/*/generations');
    }
    let attempts = 0;
    await p.route('**/conversations/*/generations', async route => {
      if (++attempts === 1) return route.abort();
      return route.fallback();
    });
    const composer = p.getByLabel('消息', {exact:true});
    await composer.fill('saved-without-generation');
    await click('send');
    await p.getByRole('button', {name:'重试本轮回复'}).waitFor();
    await p.reload();
    await p.locator('#yl-splash').waitFor({state:'detached'});
    await composer.fill('draft-after-reload');
    await p.waitForTimeout(5500);
    check('reload checks a missing reply without creating another generation', attempts === 1);
    await p.getByRole('button', {name:'重试本轮回复'}).click();
    await waitUntil(() => attempts === 2);
    await p.waitForFunction(() => !sessionStorage.getItem('yanlan.diary.live.pending.v1'));
    await p.getByLabel('发送消息',{exact:true}).waitFor();
    check('explicit retry uses the saved message and preserves the new draft', attempts === 2 &&
      data.messages.c1.filter(m => m.content === 'saved-without-generation').length === 1 &&
      await composer.inputValue() === 'draft-after-reload');
    const saved = data.messages.c1.find(m => m.content === 'saved-without-generation');
    await p.evaluate(message => sessionStorage.setItem('yanlan.diary.live.pending.v1',
      JSON.stringify({version:2, attempts:[{cid:'c1', message, content:message.content,
        createdAt:Date.now(), messageKey:'fixture-legacy-message', generationKey:'fixture-legacy-generation',
        signature:'legacy', generationRequested:false, attachment_ids:[]}]})), saved);
    await p.reload();
    await p.locator('#yl-splash').waitFor({state:'detached'});
    await p.waitForFunction(() => !sessionStorage.getItem('yanlan.diary.live.pending.v1'));
    check('legacy busy receipt clears from server evidence without a POST', attempts === 2);
    check('no browser errors', errors.length === 0);
    return;
  }
  check('chat header returns to previous page and hides idle transport note',await p.locator('.topbar [data-action=back]').count()===1 && !(await p.locator('.composer-note').innerText()).includes('模型额度'));

  await p.route('**/conversations/*/messages',async route=>{if(route.request().method()==='POST')await new Promise(r=>setTimeout(r,450));return route.fallback();});
  await p
    .getByLabel("消息", { exact: true })
    .fill("first-live-protocol-message");
  await click("send");
  await p.getByLabel("停止生成", { exact: true }).waitFor();
  await p.waitForFunction(()=>document.querySelector('.message.user:last-of-type .user-message-meta')?.textContent.includes('发送中') || [...document.querySelectorAll('.user-message-meta')].some(n=>n.textContent.includes('发送中')));
  check('user message precedes assistant waiting UI while submitting',await p.locator('.message.user').last().innerText().then(t=>t.includes('first-live-protocol-message')) && await p.locator('[data-waiting]').count()===1 && await p.locator('[data-waiting] .ink-status-label').innerText().then(t=>t==='发送中'));
  await p.unroute('**/conversations/*/messages');
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "real protocol writes message then generation",
    data.messages.c1.filter((m) => m.role === "user").length === 1 &&
      data.generations.size === 1,
  );
  check('user avatar matches assistant and aligns at top of bubble',await p.evaluate(()=>{const u=document.querySelector('.message.user'),a=document.querySelector('.message.assistant .avatar');const av=u.querySelector('.user-avatar').getBoundingClientRect(),ai=a.getBoundingClientRect(),text=u.querySelector('.message-text').getBoundingClientRect();return av.width===ai.width && av.height===ai.height && av.left>=text.right && Math.abs(av.top-text.top)<2;}));
  check(
    "SSE deltas are decoded and persisted rendering matches",
    (await p.locator(".message-text").last().innerText()).includes(
      "这是真实协议的模拟回复",
    ),
  );
  await p.locator(".thought-trigger").last().click();
  check(
    "reasoning from stream is visible",
    await p.locator(".thought").last().isVisible(),
  );
  check('reply usage contains only input output cache hit', (await p.locator('.reply-usage').last().innerText())==='↑60k tokens ↓101 tokens 59.9k cache read');
  check('regenerate is accessible circular arrow icon',await p.getByRole('button',{name:'重新生成',exact:true}).locator('svg').count()===1 && (await p.getByRole('button',{name:'重新生成',exact:true}).innerText())==='');
  const firstUser = p.locator("article.message.user").last();
  await firstUser.click({ button: "right" });
  await p.locator("dialog [data-action=last-turn-edit]").click();
  await p.locator("[data-last-turn-editor] textarea").fill("fixture-fail-edit");
  await p.getByRole("button", { name: "保存并重新生成" }).click();
  await p.waitForFunction(
    () =>
      document.querySelector("[data-last-turn-editor] button")?.textContent ===
      "保存并重新生成",
  );
  check(
    "failed edit keeps inline draft and original server text",
    (await p.locator("[data-last-turn-editor] textarea").inputValue()) ===
      "fixture-fail-edit" &&
      data.messages.c1.find((m) => m.role === "user").content ===
        "first-live-protocol-message",
  );
  await p
    .locator("[data-last-turn-editor] textarea")
    .fill("edited-live-last-turn");
  for (const width of [320, 390, 768, 1280]) {
    await p.setViewportSize({ width, height: 844 });
    check(
      "inline editor fits " + width,
      await p.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          document
            .querySelector("[data-last-turn-editor] textarea")
            .getBoundingClientRect().right <= innerWidth,
      ),
    );
  }
  await p.setViewportSize({ width: 390, height: 844 });
  await p.screenshot({ path: "/tmp/yanlan-features-inline-edit.png" });

  const beforeEdit = data.generations.size;
  await p.locator("[data-last-turn-editor]").evaluate((form) => {
    form.requestSubmit();
    form.requestSubmit();
  });

  await p.getByLabel("发送消息", { exact: true }).waitFor();
  await p.locator("[data-last-turn-editor]").waitFor({ state: "detached" });
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "inline last-user edit persists through backend and preserves old message count",
    data.messages.c1.filter((m) => m.role === "user").length === 1 &&
      data.messages.c1.find((m) => m.role === "user").content ===
        "edited-live-last-turn",
  );
  check(
    "repeated inline submit creates one generation",
    data.generations.size === beforeEdit + 1,
  );
  check(
    "latest reply hides obsolete version",
    (await p.locator("article.message.assistant").count()) === 2 &&
      (await p.locator(".reply-versions small").innerText()) === "2/2",
  );
  await p.locator(".reply-versions button").first().click();
  await p.waitForFunction(
    () =>
      document.querySelector("article.message.user .message-text")
        ?.textContent === "first-live-protocol-message",
  );
  check(
    "version switch restores associated user text",
    data.messages.c1.find((m) => m.role === "user").content ===
      "first-live-protocol-message",
  );
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});
  await p.locator(".conversation").waitFor();
  check(
    "refresh restores selected reply version",
    (await p.locator(".reply-versions small").innerText()) === "1/2",
  );
  await p.locator(".reply-versions button").nth(1).click();
  await p.waitForFunction(
    () =>
      document.querySelector("article.message.user .message-text")
        ?.textContent === "edited-live-last-turn",
  );
  await p.screenshot({ path: "/tmp/yanlan-features-last-turn.png" });
  const point = await p.locator("article.message.user").last().boundingBox();
  await p.mouse.move(point.x + point.width / 2, point.y + point.height / 2);
  await p.mouse.down();
  await p.waitForTimeout(620);
  await p.mouse.up();
  check(
    "long press opens last-user editing entry",
    await p.locator("dialog [data-action=last-turn-edit]").isVisible(),
  );
  await p.locator("dialog [data-close]").click();
  await p.locator("dialog[open]").waitFor({ state: "detached" });
  await p
    .getByLabel("消息", { exact: true })
    .fill("edit-while-running-fixture");
  await click("send");
  await p.getByLabel("停止生成", { exact: true }).waitFor();
  await p.waitForFunction(() =>
    document.querySelector(".composer-note")?.textContent.includes("正在回复"),
  );
  const generatingBeforeEdit = [...data.generations.values()].at(-1);
  await p.locator("article.message.user").last().click({ button: "right" });
  await p.locator("dialog [data-action=last-turn-edit]").click();
  await p
    .locator("[data-last-turn-editor] textarea")
    .fill("edited while generating");
  await p.getByRole("button", { name: "保存并重新生成" }).click();
  await p.locator("[data-last-turn-editor]").waitFor({ state: "detached" });
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "editing during streaming aborts old reply and displays new version",
    generatingBeforeEdit.status === "aborted" &&
      data.messages.c1.filter((m) => m.role === "user").at(-1).content ===
        "edited while generating",
  );
  await p.getByLabel("消息", { exact: true }).fill("slow-reply");
  await click("send");
  await p.getByLabel("停止生成", { exact: true }).waitFor();
  await p.getByLabel("停止生成", { exact: true }).click();
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "X invokes backend abort",
    data.calls.some((c) => c.path.endsWith("/abort")),
  );
  const before = data.generations.size;
  await p.getByLabel("消息", { exact: true }).fill("cancel-before-generation");
  await click("send");
  await p.getByLabel("停止生成", { exact: true }).click();
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "stop while sending prevents model generation",
    data.generations.size === before,
  );
  check("pre-generation stop is durably cancelled without deleting its text", data.messages.c1.some(m => m.content === "cancel-before-generation" && m.source_event?.kind === "user_send_cancelled"));
  data.cancelSendFailures = 1;
  await p.getByLabel("消息", { exact: true }).fill("cancel-before-generation");
  await click("send");
  await p.getByLabel("停止生成", { exact: true }).click();
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  await p.reload();
  await p.getByLabel("消息", { exact: true }).waitFor();
  await p.getByLabel("消息", { exact: true }).fill("cancel-before-generation");
  await click("send");
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check("lost cancellation receipt survives refresh and reconciles without a paid Generation", data.generations.size === before && data.messages.c1.filter(m => m.content === "cancel-before-generation").every(m => m.source_event?.kind === "user_send_cancelled"));
  await nav("partners");
  await p.locator("[data-action=partner][data-id=a1]").first().click();
  data.avatars.push({
    id: "fictional-gallery-avatar",
    original_name: "fictional.png",
  });
  await click("basic");
  await p.locator(".basic-avatar button").click();
  // Re-read gallery comes from entering the partner through current resources.
  await p.locator("dialog [data-close]").click();
  await nav("partners");
  await p.locator("[data-action=partner][data-id=a1]").first().click();
  await click("basic");
  await p.locator(".basic-avatar button").click();
  await p.locator("dialog [data-action=pick-avatar]").first().click();
  await p.locator("dialog[open]").waitFor({ state: "detached" });
  check(
    "manual partner avatar saves without changing another partner or user",
    data.agentAvatars.a1?.avatar_asset_id === "fictional-gallery-avatar" &&
      !data.agentAvatars.a2 &&
      !data.me,
  );
  await p.locator("header [data-action=back]").click();
  await p.locator("[data-action=prompt]").waitFor();
  await click("prompt");
  await p.locator("[name=prompt]").fill("只属于第一个伙伴的新提示词");
  await p.getByRole("button", { name: "保存提示词" }).click();
  await p.waitForFunction(() =>
    document.querySelector(".saved").textContent.includes("服务器"),
  );
  check(
    "prompt saved through scoped API",
    data.profiles.a1.system_prompt === "只属于第一个伙伴的新提示词" &&
      data.profiles.a2.system_prompt === "另一位伙伴",
  );
  await click("back");
  await p.waitForURL("**/#partner");
  const beforeBasicCalls = data.calls.length;
  await click("basic");
  await p.getByLabel("助手名字").fill("新名字");
  check("basic page does not wait for unrelated provider model lists", !data.calls.slice(beforeBasicCalls).some(c=>c.path === "/claude-code/models"));
  await p.waitForFunction(
    () =>
      document.querySelector("#basic-status").textContent === "已保存到服务器",
  );
  check("inline name server persistence", data.agents[0].name === "新名字");
  await p.locator("[data-action=picker][data-id=model]").click();
  await p.locator("[data-action=choose-model][data-id=second-model]").click();
  await p.waitForFunction(
    () =>
      document.querySelector(".picker-current") !== null &&
      document.querySelector("#app").textContent.includes("第二个接口模型"),
  );
  check(
    "runtime change retains unedited parameters",
    data.runtime.a1.model === "second-model" &&
      data.runtime.a1.params.retained === "keep",
  );
  await click("back");
  await p.waitForURL("**/#partner");
  await click("tools");
  await p.locator("[data-action=partner-mcp-card]").click();
  check(
    "unavailable MCP tool disabled",
    await p.locator("[name=s1-blocked_name]").isDisabled(),
  );
  const toolPermissionSaved=p.waitForResponse(r=>r.url().endsWith("/agents/a1/settings")&&r.request().method()==="PUT");
  await p.locator("[name=s1-read_notes]").uncheck();
  check("compact tool permission receives a real save acknowledgement",(await toolPermissionSaved).status()===200);
  check(
    "MCP tool permission saved for one partner",
    data.settings.a1.tools.read_notes === false &&
      data.settings.a2.tools.read_notes === undefined,
  );
  check("compact tool card has no visible close control",await p.locator("dialog [data-close]:visible").count()===0);
  await p.mouse.click(4,4);
  await p.locator("dialog").waitFor({ state: "hidden" });
  await p.locator("[name=s1-on]").uncheck();
  await p.waitForFunction(() =>
    document
      .querySelector(".switch-save-status")
      .textContent.includes("服务器"),
  );
  check(
    "server switch changes only partner link",
    data.links.a1[0].enabled === false && data.servers[0].enabled === 1,
  );
  await click("back");
  await p.waitForURL("**/#partner");
  await click("memory");
  await p.getByRole("switch").check();
  await p.waitForFunction(() =>
    document
      .querySelector(".switch-save-status")
      .textContent.includes("服务器"),
  );
  check(
    "memory gate and all memory tools enabled",
    data.settings.a1.memory === "managed" &&
      data.settings.a1.tools.memory_query === true &&
      data.settings.a2.memory === "off",
  );
  data.memories=['AI_PROFILE','USER_PROFILE','ANNIVERSARIES','INTIMACY'].map(section=>({id:'fixture-'+section,agent_id:'a1',section,title:section,content:'虚构当前资料',type:'NORMAL',version:13,keywords:section==='INTIMACY'?['__yanlan_intimacy_preferences']:[],fixed_slot:section==='INTIMACY'?null:section,read_policy:'ALWAYS',appends:[],revisions:[]}));
  data.memories.push({id:'fixture-user-opinion',agent_id:'a1',section:'USER_OPINIONS',title:'虚构用户观点',content:'虚构原观点',type:'OPINION',version:1,keywords:[],read_policy:'ALWAYS',fixed_slot:null,appends:[],revisions:[]});
  data.fixtureHistory=Array.from({length:12},(_,i)=>({id:'history-'+i,operation:'update',created_at:'2026-10-21T01:00:00Z',source:'user:fixture',restorable:true,legacy:false,before:{content:'虚构历史修改前 '+(12-i),appends:[]},after:{content:'虚构历史修改后 '+(12-i),appends:[]}}));
  data.fixtureProposals=[{id:'fixture-proposal',before_state:{base_snapshot:{content:'虚构原观点'},request:{id:'fixture-user-opinion',title:'虚构观点提案',expected_version:1,new_content:'用户确认的虚构新观点',reason:'仅为验收的虚构提案'}}}];
  await p.locator("[data-action=zone][data-id=stars]").click();
  await p.locator(".memory-scene").waitFor();
  check(
    "memory scene reuses backend implementation",
    (await p.locator(".memory-scene [data-live-home]").count()) === 1,
  );
  check(
    "memory world shares paper background",
    await p
      .locator(".memory-scene")
      .evaluate(
        (n) => getComputedStyle(n).backgroundColor === "rgb(245, 245, 242)",
      ),
  );
  await p.locator('[data-slot=AI_PROFILE]').click();await p.locator('.memory-text').waitFor();
  await p.locator('.memory-card-actions summary').filter({hasText:'记录与历史'}).click();await p.locator('[data-history]').click();
  await p.locator('[data-history-list] details').first().waitFor();await p.locator('[data-history-list] summary').first().click();
  await p.screenshot({path:'/tmp/yanlan-memory-history-phone.png'});
  await p.locator('[data-history-more]').click();await p.waitForFunction(()=>document.querySelectorAll('[data-history-list]>details').length===12);
  check('memory history reads older pages on demand',await p.locator('[data-history-list]>details').count()===12);
  await p.locator('[data-history-list]>details').first().getByRole('button',{name:'恢复修改后版本为当前记忆',exact:true}).click();
  await p.waitForFunction(()=>document.querySelector('.memory-text')?.textContent==='虚构历史修改后 12');
  check('history restore sends the displayed current version and affects only the selected memory',data.fixtureRestoreRequest.expected_version===13&&data.memories.find(m=>m.id==='fixture-USER_PROFILE').content==='虚构当前资料');
  await p.keyboard.press('Escape');await p.locator('[data-proposals]').click();
  await p.locator('.memory-card').getByRole('button',{name:'确认这次修改'}).waitFor();
  check('user opinion proposal is shown before applying any change',data.memories.find(m=>m.id==='fixture-user-opinion').content==='虚构原观点');
  await p.screenshot({path:'/tmp/yanlan-memory-confirmation-phone.png'});
  await p.locator('.memory-card').getByRole('button',{name:'确认这次修改'}).click();
  await p.getByText('没有待确认的观点。',{exact:true}).waitFor();
  check('independent user confirmation applies the displayed proposal',data.memories.find(m=>m.id==='fixture-user-opinion').content==='用户确认的虚构新观点');
  await p.keyboard.press('Escape');
  await p.screenshot({ path: "/tmp/yanlan-diary-unified-memory.png" });
  await p.locator(".memory-scene [data-live-home]").click();
  await p.waitForURL("**/#home");
  await nav("home");
  check(
    "home displays backend daily usage",
    (await p.locator(".home-time").innerText()).includes("2 分钟"),
  );
  const beforeSettingsCalls = data.calls.length;
  await nav("settings");
  check("settings navigation skips full resource reload", !data.calls.slice(beforeSettingsCalls).some(c => c.path === "/agents" || c.path === "/provider-connections" || c.path === "/mcp-servers"));
  await click("servers");
  await p.locator("[data-action=server]").click();
  await p.locator("[data-header-editor] [name=header-name]").waitFor();
  check(
    "global MCP editor loads real header fields",
    (await p.locator("[name=header-name]").count()) === 1 &&
      (await p.locator("[name=header-value]").count()) === 1,
  );
  check(
    "MCP uses unified bottom sheet instead of old overlay",
    (await p.locator(".v03-panel").count()) === 0 &&
      (await p.locator('#sheet[data-kind="mcp-editor"][open] [data-edit-mcp]').count()) === 1,
  );
  await p.screenshot({ path: "/tmp/yanlan-diary-unified-mcp.png" });
  await p.locator("[data-test]").click();
  await p.waitForFunction(()=>document.querySelector('[data-test]')?.textContent==='×');
  check('MCP failure shows cross and safe failure detail',await p.locator('[data-test-error]').innerText().then(t=>t.length>0));
  check('MCP editor removes independent discover and duplicate header-save controls',await p.locator('[data-discover]').count()===0 && await p.getByRole('button',{name:'加密保存请求头'}).count()===0);
  await p.locator("[name=header-name]").fill("X-Fixture");
  await p.locator("[name=header-value]").fill("fictional-header-value");
  await p.getByRole("button", { name: "保存连接", exact:true }).click();
  await p.waitForFunction(() =>
    document
      .querySelector("[name=header-value]")
      ?.placeholder.includes("已保存"),
  );
  check(
    "real MCP header save does not echo values",
    data.headers[0].value === "fictional-header-value" &&
      (await p.locator("[name=header-value]").inputValue()) === "",
  );
  await p.getByRole("button", { name: "保存连接", exact:true }).click();
  await p.waitForFunction(() =>
    document
      .querySelector("[data-resource-status]")
      ?.textContent.includes("已保存"),
  );
  check(
    "unchanged masked header preserves server value",
    data.headers[0].value === "fictional-header-value",
  );
  await p.locator("#sheet [data-close]").click();
  await p.locator("#sheet[open]").waitFor({ state: "detached" });
  await p.context().route('https://oauth.fixture.example/**',r=>r.fulfill({status:200,contentType:'text/html',body:'<p>Fictional OAuth authorization page</p>'}));
  const reloadMcp = async () => { await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});await p.locator('#app .topbar').waitFor();await nav('settings');await click('servers'); };
  data.fixtureOAuthDiscovery='none';await reloadMcp();
  await p.locator('[data-mcp-row="s1"] [data-mcp-toggle]').waitFor({state:'visible'});
  check('anonymous MCP handshake hides OAuth and shows the enable switch',!await p.locator('[data-mcp-row="s1"] [data-mcp-oauth]').isVisible());
  data.fixtureOAuthDiscovery='unknown';await reloadMcp();
  await p.locator('[data-mcp-row="s1"] [data-mcp-check]').waitFor({state:'visible'});
  check('unknown auth preserves the real enable control with an explicit uncertainty note',!await p.locator('[data-mcp-row="s1"] [data-mcp-oauth]').isVisible() && await p.locator('[data-mcp-row="s1"] [data-mcp-toggle]').isVisible() && (await p.locator('[data-mcp-row="s1"] [data-oauth-discovery]').innerText()).length > 0);
  data.fixtureOAuthDiscovery='oauth';await p.locator('[data-mcp-row="s1"] [data-mcp-check]').click();
  await p.locator('[data-mcp-row="s1"] [data-mcp-oauth]').waitFor({state:'visible'});
  check('OAuth-required server replaces its enable switch with authorization',await p.locator('[data-mcp-row="s1"] [data-mcp-oauth]').isVisible() && !await p.locator('[data-mcp-row="s1"] [data-mcp-toggle]').isVisible());
  const popupPromise=p.waitForEvent('popup');await p.locator('[data-mcp-row="s1"] [data-mcp-oauth]').click();const popup=await popupPromise;await popup.waitForURL('https://oauth.fixture.example/**');
  check('OAuth list action opens authorization page using backend flow',data.servers[0].auth_type==='oauth' && data.calls.some(c=>c.path.endsWith('/oauth/start')));await popup.close();
  data.fixtureOAuthConnected=true;
  await p.locator('[data-mcp-row="s1"] [data-mcp-toggle]').waitFor({state:'visible'});
  check('successful OAuth replaces authorization with the existing enable switch',!await p.locator('[data-mcp-row="s1"] [data-mcp-oauth]').isVisible());
  const nameBox=await p.locator('[data-mcp-row="s1"] .row').boundingBox(),switchBox=await p.locator('[data-mcp-row="s1"] [data-mcp-toggle]').boundingBox();
  check('MCP name and enable switch occupy the same row',nameBox && switchBox && Math.abs(nameBox.y+nameBox.height/2-switchBox.y-switchBox.height/2)<8);
  data.fixtureOAuthConnected=false;await reloadMcp();
  await p.locator('[data-mcp-row="s1"] [data-mcp-oauth]').waitFor({state:'visible'});
  check('reauthorization replaces the enable switch again',!await p.locator('[data-mcp-row="s1"] [data-mcp-toggle]').isVisible());
  data.fixtureOAuthConnected=true;await reloadMcp();
  await p.locator('[data-mcp-row="s1"] [data-mcp-toggle]').waitFor({state:'visible'});
  await p.screenshot({path:'/tmp/yanlan-mcp-oauth-state-switch.png'});
  await p.locator('[data-mcp-row="s1"] [name=enabled]').uncheck();
  await p.waitForFunction(()=>document.querySelector('[data-mcp-row="s1"] .switch-save-status')?.textContent.includes('服务器'));
  check(
    "global MCP setting uses global API not partner link",
    data.servers[0].enabled === false && data.links.a1[0].enabled === false,
  );
  await p.locator("header [data-action=home]").click();
  await p.waitForURL("**/#home");
  await nav("settings");
  await click("providers");
  await p.locator("[data-action=provider]").first().click();
  await p.locator("[data-edit-provider]").waitFor();
  check(
    "provider has one native diary form and no duplicate add form",
    (await p.locator("[data-edit-provider]").count()) === 1 &&
      (await p.locator("[data-provider]").count()) === 0 &&
      (await p.locator(".v03-card").count()) === 0,
  );
  await p.locator("[data-edit-provider] [name=name]").fill("更新后的连接名字");
  await p.locator("[data-edit-provider] button").click();
  await p.waitForFunction(() =>
    document
      .querySelector("[data-resource-status]")
      ?.textContent.includes("已保存"),
  );
  check(
    "native provider persists only edited fields",
    data.connections[0].name === "更新后的连接名字" &&
      data.connections[0].enabled === 1,
  );
  await p.locator("[data-models]").click();
  await p.locator(".resource-model").first().waitFor();
  check(
    "native provider shows real catalog",
    (await p.locator("[data-model-list]").innerText()).includes(
      "fixture-model",
    ),
  );
  await p.locator("[data-manual]").click();
  await p.locator("[name=model]").fill("fixture-custom");
  await p.locator("[name=display_name]").fill("手动测试模型");
  await p.locator("[name=supports_tools]").check();
  await p.locator("[data-manual-model] button").click();
  await p.waitForFunction(() =>
    document
      .querySelector("[data-model-list]")
      ?.textContent.includes("模型已保存"),
  );
  check(
    "manual model capability saved without toggling provider",
    data.manualModel?.model === "fixture-custom" &&
      data.manualModel?.supports_tools === true &&
      data.connections[0].enabled === 1,
  );
  await p.screenshot({ path: "/tmp/yanlan-diary-unified-provider.png" });
  for (const width of [320, 390, 768, 1280]) {
    await p.setViewportSize({ width, height: 844 });
    check(
      "native resource page fits " + width,
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  await p.locator("header [data-action=home]").click();
  for (const width of [320, 390, 768, 1280]) {
    await p.setViewportSize({ width, height: 844 });
    check(
      "connected layout fits " + width,
      await p.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  }
  await p.setViewportSize({ width: 390, height: 844 });
  await p.screenshot({ path: "/tmp/yanlan-diary-live-home.png" });
  await nav("settings");
  await click("servers");
  check(
    "MCP list has no prototype connection wording",
    !(await p.locator("main").innerText()).includes("示例连接"),
  );
  await click("new-server");
  await p.locator("dialog [name=name]").fill("新纸页 MCP");
  await p.locator("dialog [name=url]").fill("https://example.com/new-mcp");
  await p.locator("dialog form button").click();
  await p.locator("[data-edit-mcp]").waitFor();
  check(
    "native MCP creation opens persisted server without navigation deadlock",
    data.servers.at(-1).name === "新纸页 MCP" && data.servers.at(-1).enabled === false &&
      (await p.locator("[data-edit-mcp] [name=name]").inputValue()) ===
        "新纸页 MCP",
  );
  await p.locator("header [data-action=back]").click();
  await p.locator("[data-action=new-server]").waitFor();
  check(
    "resource page back returns to server list",
    (await p.locator("[data-action=new-server]").count()) === 1,
  );
  await nav("partners");
  await p.locator("[data-action=partner][data-id=a1]").first().click();
  await click("partner-history");
  check(
    "history excludes other partner",
    (await p.locator("[data-action=open-chat][data-id=c2]").count()) === 0,
  );
  await nav("partners");
  await p.locator("[data-action=partner][data-id=a1]").first().click();
  data.runtime.a1.capabilities={...data.runtime.a1.capabilities,context_window_mode:"auto",context_window_tokens:8192};
  await click("model");
  check("explicit auto mode wins over an inactive legacy window field",await p.locator("[name=context_window_mode]").inputValue()==="auto");
  await p.locator('details').first().evaluate(el=>el.open=true);
  await p.locator('[name=context_window_mode]').selectOption('manual');await p.locator('[name=context_window_tokens]').fill('65536');
  await p.locator('[data-form=model] button[type=submit], [data-form=model] button.primary').first().click();
  await p.waitForTimeout(250);
  check('manual context window saves through the actual connected form',Object.values(data.runtime).some(r=>r.capabilities.context_window_mode==='manual'&&r.capabilities.context_window_tokens===65536));

  await p.locator("[name=about]").fill("未手动保存的文字");
  await p.getByRole("switch", { name: "允许模型使用已授权工具" }).uncheck();
  await p.waitForFunction(() =>
    document
      .querySelector(".switch-save-status")
      .textContent.includes("服务器"),
  );
  check(
    "runtime toggle does not save unrelated text draft",
    data.runtime.a1.capabilities.tools === false &&
      data.profiles.a1.about === "",
  );
  await nav("partners");
  await click("create-partner");
  await p.locator("dialog [name=name]").fill("新建联网伙伴");
  await p.getByRole("button", { name: "创建伙伴" }).click();
  await p.waitForURL("**/#basic");
  const created = data.agents.at(-1);
  check(
    "new agent creation enters real configuration",
    created.name === "新建联网伙伴" &&
      created.configuration_state === "pending",
  );
  await p.locator("[data-action=picker][data-id=provider]").click();
  await p.locator("[data-action=choose-provider]").first().click();
  await p.waitForFunction(() =>
    document
      .querySelector(".picker-current")
      ?.textContent.includes("更新后的连接名字"),
  );
  check(
    "choosing runtime completes pending agent configuration",
    created.configuration_state === "ready" &&
      data.runtime[created.id].model === "fixture-model",
  );
  await nav("chat");
  await click("new-chat");
  await p
    .locator(`dialog [data-action=start-chat][data-id=${created.id}]`)
    .click();
  await p.waitForURL("**/#chat");
  check(
    "new conversation uses selected agent",
    data.conversations.at(-1).agent_id === created.id,
  );
  await p.getByLabel("消息", { exact: true }).fill("保留但不发送的草稿");
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});
  await p.locator(".conversation").waitFor();
  check(
    "live draft survives reload without extra sends",
    (await p.getByLabel("消息", { exact: true }).inputValue()) ===
      "保留但不发送的草稿",
  );
  await p.getByLabel("消息", { exact: true }).fill("slow-reply");
  await click("send");
  async function waitUntil(fn) {
    const end = Date.now() + 15000;
    while (!fn()) {
      if (Date.now() > end) throw new Error("Fixture condition timed out");
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const cid = data.conversations.at(-1).id;
  await waitUntil(() => !!data.pref?.data?.diary_v1?.active?.[cid]);
  await p.getByText('思考中',{exact:true}).waitFor();
  check('API accepted generation shows thinking stage',await p.locator('.ink-status-label').innerText()==='思考中');
  await p.getByText('回复中',{exact:true}).waitFor();
  check('API text delta changes status to replying',await p.locator('.ink-status-label').innerText()==='回复中');
  const userBubble = p.locator('.message.user').last().locator('.message-text');
  const beforeBubble = await userBubble.boundingBox();await p.waitForTimeout(300);const afterBubble = await userBubble.boundingBox();
  check('assistant stream does not stretch the user bubble',Math.abs(beforeBubble.height-afterBubble.height)<1 && Math.abs(beforeBubble.width-afterBubble.width)<1);
  check('regenerate is absent while a generation is active',await p.getByRole('button',{name:'重新生成',exact:true}).count()===0);

  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});
  await p.locator(".conversation").waitFor();
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "reload resumes stream without duplicating database prefix",
    (await p.locator(".message-text").last().innerText()).replace(/\s/g, "") ===
      "这是真实协议的模拟回复",
  );
  check('user timestamp appears under avatar',await p.locator('.message.user').last().locator('time').getAttribute('datetime')==='2026-10-18T20:23:00Z');
  check('assistant timestamp shares footer with usage and regenerate',await p.locator('.message.assistant').last().locator('.reply-footer .reply-time').count()===1 && await p.locator('.message.assistant').last().locator('.reply-footer .regenerate-icon').count()===1);
  await p.screenshot({path:'/tmp/yanlan-polish-chat.png',fullPage:true});
  // Force the no-SSE path while keeping a local fake provider. No real model request.
  await p.route('**/generations/*/stream',async route=>{await new Promise(r=>setTimeout(r,4200));await route.abort().catch(()=>{});});
  await p.getByLabel("消息", { exact: true }).fill("paper-ui-long-stream");
  await click("send");
  await p.locator(".thought-trigger[aria-busy=true]").last().waitFor();
  const thinking = p.locator(".thought-trigger[aria-busy=true]").last();
  check(
    "pending generation expands the real reasoning panel by default before tokens",
    (await p.locator(".ink-status").count()) === 1 &&
      (await thinking.getAttribute("aria-expanded")) === "true",
  );
  await p.waitForFunction(() =>
    document
      .querySelector(".message.assistant:last-child .thought")
      ?.textContent.includes("第一段"),
  );
  check(
    "real reasoning chunks arrive before body completes",
    !(await p.locator(".message-text").last().innerText()).includes('最后一行'),
  );
  check('opening chat and receiving SSE do not fetch private recall snapshots',!data.calls.some(c=>c.path.endsWith('/memory-snapshot')));
  const recallButton=p.locator('.message.assistant').last().locator('[data-action=recall]');
  const headBefore=await p.locator('.message.assistant').last().locator('.message-head').boundingBox();
  await recallButton.click();await p.locator('.message.assistant').last().locator('.recall-content').getByText('虚构固定资料',{exact:true}).waitFor();
  check('recall displays names without body, IDs, versions or match internals',!(await p.locator('.recall-content').last().innerText()).includes('FROZEN_PRIVATE_FIXTURE')&&!JSON.stringify(await p.locator('.recall-content').last().innerText()).includes('fixture-always'));
  check('recall and reasoning share exactly one panel with mutually exclusive aria state',await p.locator('.message.assistant').last().locator('.thought-shell').count()===1 && await recallButton.getAttribute('aria-expanded')==='true' && await thinking.getAttribute('aria-expanded')==='false');
  await p.waitForFunction(()=>document.querySelector('.message.assistant:last-child .reasoning-content')?.textContent.includes('公开摘要 44'));
  check('real reasoning accumulates while recall stays selected',await recallButton.getAttribute('aria-expanded')==='true' && await p.locator('.reasoning-content').last().isHidden());
  const headAfter=await p.locator('.message.assistant').last().locator('.message-head').boundingBox();
  check('panel switching does not change header dimensions',Math.abs(headBefore.height-headAfter.height)<1);
  await p.screenshot({path:'/tmp/yanlan-memory-recall-phone.png'});
  await thinking.click();
  check('switching back reveals all accumulated real reasoning',await thinking.getAttribute('aria-expanded')==='true' && (await p.locator('.reasoning-content').last().innerText()).includes('公开摘要 44'));
  check('private recall text never enters diagnostics or browser storage',await p.evaluate(()=>!JSON.stringify(window.YanlanDiagnostics.report('day')).includes('FROZEN_PRIVATE_FIXTURE') && !JSON.stringify({...localStorage,...sessionStorage}).includes('FROZEN_PRIVATE_FIXTURE')));
  await p.locator(".thought-trigger").last().click();
  await p.waitForFunction(() =>
    document
      .querySelector(".message.assistant:last-child .thought")
      ?.textContent.includes("公开摘要 44"),
  );
  await p.locator(".thought-trigger").last().click();
  check(
    "collapsed reasoning continues accumulating",
    (await p.locator(".thought").last().innerText()).includes("公开摘要 44"),
  );
  const thought = p.locator(".thought").last();
  await thought.evaluate((n) => {
    n.scrollTop = 0;
    n.dispatchEvent(new Event("scroll"));
  });
  await p.waitForFunction(() =>
    document
      .querySelector(".message.assistant:last-child .message-text")
      ?.textContent.includes("第27段"),
  );
  const messages = p.locator("#messages");
  await messages.evaluate((n) => {
    n.scrollTop = 0;
    n.dispatchEvent(new Event("scroll"));
  });
  await p.waitForFunction(() =>
    document
      .querySelector(".message.assistant:last-child .thought")
      ?.textContent.includes("正文之后"),
  );
  check(
    "reasoning scroll stays put after user scrolls up",
    await thought.evaluate((n) => n.scrollTop < 5),
  );
  check(
    "main viewport does not steal scroll position",
    await messages.evaluate((n) => n.scrollTop < 5),
  );
  await messages.evaluate((n) => {
    n.scrollTop = n.scrollHeight;
    n.dispatchEvent(new Event("scroll"));
  });
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "completion stops ink animation and preserves real thought",
    (await p.locator(".ink-status").count()) === 0 &&
      (await p.locator(".thought").last().innerText()).includes("正文之后"),
  );
  check(
    "alternating body Markdown renders code",
    (
      await p
        .locator(".message.assistant")
        .last()
        .locator("pre code")
        .innerText()
    ).includes("answer = 42"),
  );
  check(
    "disconnect replay does not duplicate reasoning",
    (await p.locator(".thought").last().innerText()).split("公开摘要第一段")
      .length === 2,
  );
  check("diagnostics observes actual SSE interruption and recovery without reply payloads", await p.evaluate(() => { const e=window.YanlanDiagnostics.snapshot().events;return e.some(x=>x.kind==="sse.interrupted") && !e.some(x=>x.kind==="sse.recovered") && window.YanlanDiagnostics.snapshot().reconnect === "已恢复事件读取" && !JSON.stringify(e).includes("paper-ui-long-stream"); }));
  await p.unroute("**/generations/*/stream");
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});
  await p.locator(".conversation").waitFor();
  await p.locator(".thought-trigger").last().click();
  check(
    "reload restores saved public reasoning",
    (await p.locator(".thought").last().innerText()).includes("正文之后"),
  );
  const readsBefore=data.calls.filter(c=>c.path.endsWith('/memory-snapshot')).length;
  await p.route('**/memory-snapshot',r=>r.abort());
  await p.locator('.message.assistant').last().locator('[data-action=recall]').click();
  await p.locator('.recall-content').last().getByRole('button',{name:'重试',exact:true}).waitFor();
  check('offline snapshot load has a retry state without resending chat',data.calls.filter(c=>c.path.endsWith('/memory-snapshot')).length===readsBefore);
  await p.unroute('**/memory-snapshot');await p.locator('.recall-content').last().getByRole('button',{name:'重试',exact:true}).click();
  await p.locator('.recall-content').last().getByText('虚构固定资料',{exact:true}).waitFor();
  check('refresh retrieves the same generation snapshot on explicit click',data.calls.filter(c=>c.path.endsWith('/memory-snapshot')).length===readsBefore+1);
  await p.emulateMedia({reducedMotion:'reduce'});
  const reducedThought=p.locator('.message.assistant').last().locator('[data-action=thought]');await reducedThought.focus();await p.keyboard.press('Enter');
  check('keyboard switches the common panel with reduced motion and correct aria state',await reducedThought.getAttribute('aria-expanded')==='true' && await p.locator('.thought-shell').last().evaluate(n=>n.getAnimations().length===0));
  await p.emulateMedia({reducedMotion:'no-preference'});

  await p.route('**/generations/*/stream',async route=>{await new Promise(r=>setTimeout(r,4200));await route.abort().catch(()=>{});});
  // Drop more than the old four-retry budget. Complete on the server while offline.
  let networkBlocked=false, failFinalRead=false, finalReadFailures=0;
  await p.route('**/api/v1/**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if(networkBlocked && /\/generations\/[^/]+(?:\/events|\/stream)?$/.test(path)) return route.abort();
    if(failFinalRead && /\/conversations\/[^/]+\/messages$/.test(path) && route.request().method()==='GET'){
      failFinalRead=false;finalReadFailures++;return route.abort();
    }
    return route.fallback();
  });
  const beforeRecovery=data.generations.size;
  await p.getByLabel('消息',{exact:true}).fill('slow-reply');await click('send');
  await waitUntil(()=>data.generations.size===beforeRecovery+1);
  networkBlocked=true;
  await p.waitForTimeout(11000);
  check('network loss keeps original generation reserved and stoppable',await p.getByLabel('停止生成',{exact:true}).count()===1 && data.generations.size===beforeRecovery+1);
  networkBlocked=false;failFinalRead=true;
  await p.evaluate(()=>window.dispatchEvent(new Event('online')));
  await p.getByLabel('发送消息',{exact:true}).waitFor({timeout:30000});
  check('reconnect retrieves completed original reply despite final message read failure',finalReadFailures===1 && data.generations.size===beforeRecovery+1 && (await p.locator('.message-text').last().innerText()).replace(/\s/g,'')==='这是真实协议的模拟回复');
  await p.unroute('**/api/v1/**');
  // Observe real-time external stages without the earlier artificial SSE buffering.
  await p.unroute('**/generations/*/stream');
  // External/Claude P must recover without the API-only last-turn or saved active preference.
  const recoveryAgent=data.conversations.find(c=>c.id===cid).agent_id;
  const priorRuntime=data.runtime[recoveryAgent];
  data.runtime[recoveryAgent]={...priorRuntime,runtime_type:'external'};
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});await p.locator('.conversation').waitFor();
  await p.getByLabel('发送消息',{exact:true}).waitFor();
  const externalBefore=data.generations.size;
  await p.getByLabel('消息',{exact:true}).fill('slow-reply');await click('send');
  await waitUntil(()=>data.generations.size===externalBefore+1).catch(async error=>{
    // Fictional fixture diagnostics only; keep the original deadline and assertion.
    const uiState=await p.evaluate(()=>({
      inputLength:document.querySelector('[name=message]')?.value?.length??null,
      sendAction:document.querySelector('form[data-form=send] .send')?.dataset.action??null,
      stopVisible:!!document.querySelector('[aria-label="停止生成"]'),
      pending:!!sessionStorage.getItem('yanlan.diary.live.pending.v1'),
      auth:document.body.dataset.auth,
    }));
    console.error('FICTIONAL_EXTERNAL_SEND_TIMEOUT',{expected:externalBefore+1,actual:data.generations.size,uiState});
    throw error;
  });
  await p.getByText('思考中',{exact:true}).waitFor();
  check('external mode uses thinking status after acceptance',await p.locator('.ink-status-label').innerText()==='思考中');
  await p.getByText('回复中',{exact:true}).waitFor();
  check('external public text delta changes status to replying',await p.locator('.ink-status-label').innerText()==='回复中');
  await p.locator('.message.assistant').last().locator('[data-action=recall]').click();
  await p.locator('.recall-content').last().getByText('虚构固定资料',{exact:true}).waitFor();
  check('external reply recall is scoped to its own generation',await p.locator('.message.assistant').last().locator('[data-action=recall]').getAttribute('aria-expanded')==='true');

  data.pref.data.diary_v1.active={};
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});await p.locator('.conversation').waitFor();
  await p.getByLabel('发送消息',{exact:true}).waitFor();
  check('external runtime refresh discovers original generation without saved active preference',data.generations.size===externalBefore+1 && (await p.locator('.message-text').last().innerText()).replace(/\s/g,'')==='这是真实协议的模拟回复');
  // The generation POST commits, but its 202 response never reaches the browser.
  let dropped=false;
  await p.route('**/conversations/*/generations',async route=>{
    if(route.request().method()==='POST' && !dropped){dropped=true;await route.fetch();return route.abort();}
    return route.fallback();
  });
  const lostBefore=data.generations.size,usersBefore=data.messages[cid].filter(m=>m.role==='user').length;
  await p.getByLabel('消息',{exact:true}).fill('lost-accepted-generation-response');await click('send');
  await waitUntil(()=>dropped && data.generations.size===lostBefore+1);
  await p.waitForTimeout(900);
  check('unconfirmed submission retains original idempotency identity',await p.evaluate(()=>!!JSON.parse(sessionStorage.getItem('yanlan.diary.live.pending.v1'))?.attempts?.[0]?.generationKey));
  data.pref.data.diary_v1.active={};
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});await p.locator('.conversation').waitFor();
  await p.waitForFunction(()=>!sessionStorage.getItem('yanlan.diary.live.pending.v1'));
  await p.getByLabel('发送消息',{exact:true}).waitFor();
  check('lost POST response plus reload replays same request without another CLI turn',data.generations.size===lostBefore+1 && data.messages[cid].filter(m=>m.role==='user').length===usersBefore+1 && (await p.locator('.message-text').last().innerText()).replace(/\s/g,'')==='这是真实协议的模拟回复');
  await p.unroute('**/conversations/*/generations');
  data.runtime[recoveryAgent]=priorRuntime;
  await p.unroute("**/generations/*/stream");
  await p.getByLabel("消息", { exact: true }).fill("paper-ui-no-reason");
  await click("send");
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "model without public reasoning has no invented final trace",
    (await p
      .locator(".message.assistant")
      .last()
      .locator(".thought-trigger:visible,.reasoning-content:visible")
      .count()) === 0,
  );
  await p.locator('.message.assistant').last().locator('[data-action=recall]').click();
  await p.locator('.recall-content').last().getByText('该轮未启用记忆',{exact:true}).waitFor();
  check('disabled memory has an accurate empty state and does not invent remembered content',!(await p.locator('.recall-content').last().innerText()).includes('FROZEN_PRIVATE_FIXTURE'));
  await p.getByLabel("消息", { exact: true }).fill("paper-ui-error");
  await click("send");
  await p.getByLabel("发送消息", { exact: true }).waitFor();
  check(
    "generation error removes loading marker",
    (await p.locator(".ink-status").count()) === 0,
  );
  // A definitive preflight error must not reserve another conversation's outbox.
  let rejectA,releaseB,aSubmitted=false;const waitingA=new Promise(resolve=>rejectA=resolve),waitingB=new Promise(resolve=>releaseB=resolve);
  await p.route(`**/conversations/${cid}/generations`,async r=>{aSubmitted=true;await waitingA;return r.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:{code:'validation_error',user_message:'虚构窗口校验失败'}})});});
  await p.getByLabel('消息',{exact:true}).fill('fictional-preflight-A');await click('send');await waitUntil(()=>aSubmitted);
  check('failed A submission is retained under its own conversation',await p.evaluate(cid=>JSON.parse(sessionStorage.getItem('yanlan.diary.live.pending.v1')).attempts.some(a=>a.cid===cid),cid));
  await nav('chat');await p.locator('[data-action=open-chat][data-id=c2]').click();await p.locator('.conversation').waitFor();
  await p.route('**/generations/*/stream',async r=>{await waitingB;return r.fallback();});
  await p.getByLabel('消息',{exact:true}).fill('fictional-independent-B');await click('send');await p.getByLabel('停止生成',{exact:true}).waitFor();
  rejectA();await p.waitForTimeout(300);check('late A failure cannot clear B stop button',await p.getByLabel('停止生成',{exact:true}).isVisible());
  releaseB();await p.unroute('**/generations/*/stream');await p.getByLabel('发送消息',{exact:true}).waitFor();
  check('A preflight failure does not block B or mix its message/history',data.messages.c2.some(m=>m.content==='fictional-independent-B')&&!data.messages[cid].some(m=>m.content==='fictional-independent-B'));
  await p.unroute(`**/conversations/${cid}/generations`);await nav('chat');await p.locator(`[data-action=open-chat][data-id="${cid}"]`).click();await p.locator('.conversation').waitFor();
  await p.getByLabel('消息',{exact:true}).fill('fictional-preflight-A');await click('send');await p.getByLabel('发送消息',{exact:true}).waitFor();
  check('fixed A resumes original saved message without duplicate send',data.messages[cid].filter(m=>m.content==='fictional-preflight-A').length===1);
  await nav("appearance");
  check(
    "appearance is two quiet rows",
    (await p.locator(".topbar h1").innerText()) === "外观" &&
      (await p.locator(".page-intro").count()) === 0 &&
      (await p.locator(".appearance-form label").count()) === 2,
  );
  check('font input stays compact on right in the same row',await p.locator('.appearance-row').evaluate(n=>{const i=n.querySelector('input').getBoundingClientRect(),r=n.getBoundingClientRect();return Math.abs((i.top+i.height/2)-(r.top+r.height/2))<3 && i.width<80 && r.right-i.right<12;}));
  await p.getByRole("switch", { name: "Spark" }).uncheck();
  check("Spark really hides", await p.locator(".floating-spark").isHidden());
  await p.getByLabel("聊天字体大小").fill("28");
  await p.getByLabel("聊天字体大小").blur();
  await p.waitForFunction(
    () => document.querySelector(".inline-status")?.textContent === "已保存",
  );
  check(
    "font preference persisted to backend",
    data.pref.data.diary_v1.fontSize === 28,
  );
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});
  await p.locator(".conversation").waitFor();
  await nav("appearance");
  await p.locator(".appearance-form").waitFor();
  check(
    "appearance survives reload",
    (await p.getByLabel("聊天字体大小").inputValue()) === "28" &&
      (await p.locator(".floating-spark").isHidden()),
  );
  await p.getByRole("switch", { name: "Spark" }).check();
  await p.getByLabel("聊天字体大小").fill("0");
  await p.getByLabel("聊天字体大小").blur();
  check(
    "out-of-range font does not persist",
    data.pref.data.diary_v1.fontSize === 28 &&
      (await p.getByLabel("聊天字体大小").evaluate((n) => !n.validity.valid)),
  );
  await p.getByLabel("聊天字体大小").fill("100");
  await p.getByLabel("聊天字体大小").blur();
  await p.waitForFunction(
    () => document.querySelector(".inline-status")?.textContent === "已保存",
  );
  check("maximum font accepted", data.pref.data.diary_v1.fontSize === 100);
  await p.getByLabel("聊天字体大小").fill("1");
  await p.getByLabel("聊天字体大小").blur();
  await p.waitForFunction(
    () => document.querySelector(".inline-status")?.textContent === "已保存",
  );
  check(
    "minimum font still keeps reasoning smaller",
    data.pref.data.diary_v1.fontSize === 1 &&
      (await p.evaluate(
        () =>
          parseFloat(
            getComputedStyle(document.documentElement).getPropertyValue(
              "--thought-font",
            ),
          ) < 1,
      )),
  );
  await p.getByLabel("聊天字体大小").fill("28");
  await p.getByLabel("聊天字体大小").blur();
  await p.waitForFunction(
    () => document.querySelector(".inline-status")?.textContent === "已保存",
  );
  await nav("chat");
  await p.locator(`[data-action=open-chat][data-id="${cid}"]`).click();
  await p.locator(".message.user .message-text").first().waitFor();
  check(
    "user and AI font scale together, thought remains smaller",
    await p.evaluate(() => {
      const u = document.querySelector(".message.user .message-text"),
        a = document.querySelector(".message.assistant .message-text"),
        t = document.querySelector(".thought");
      return (
        getComputedStyle(u).fontSize === "28px" &&
        getComputedStyle(a).fontSize === "28px" &&
        parseFloat(getComputedStyle(t).fontSize) < 28
      );
    }),
  );
  await nav("settings");
  await click("gallery");
  check(
    "gallery has four columns and no filenames",
    (await p
      .locator(".avatar-gallery")
      .evaluate(
        (n) => getComputedStyle(n).gridTemplateColumns.split(" ").length,
      )) === 4 &&
      (await p.locator(".avatar-gallery").innerText()).trim() === "＋",
  );
  const beforeAvatar = data.me?.avatar_asset_id,
    beforePartner = data.agentAvatars.a1?.avatar_asset_id;
  await p
    .locator(".avatar-add input")
    .setInputFiles({
      name: "gallery-added.png",
      mimeType: "image/png",
      buffer: Buffer.from("fictional upload bytes"),
    });
  await p.waitForFunction(
    () => document.querySelectorAll(".avatar-gallery img").length === 2,
  );
  check(
    "gallery plus uploads without changing any selected avatar",
    data.me?.avatar_asset_id === beforeAvatar &&
      data.agentAvatars.a1?.avatar_asset_id === beforePartner,
  );
  // Browser upload/attachment-only submission is independent from native model modality.
  const attachmentAgent=data.conversations.find(c=>c.id===cid).agent_id,originalAttachmentRuntime=data.runtime[attachmentAgent];
  data.runtime[attachmentAgent]={...originalAttachmentRuntime,runtime_type:'deepseek',model:'deepseek-flash'};
  data.pref.data.diary_v1.last=cid;
  await p.reload();await p.locator('#yl-splash').waitFor({state:'detached'});await p.locator('.conversation').waitFor();await p.getByLabel('发送消息',{exact:true}).waitFor();
  for(const [name,mime] of [['fictional-note.txt','text/plain'],['fictional-image.png','image/png']]){
    const attachmentId='fictional-upload-'+name;
    await p.route('**/api/v1/attachments',route=>route.fulfill({status:201,contentType:'application/json',body:JSON.stringify({attachment:{id:attachmentId,original_name:name,mime_type:mime,status:'ready'}})}));
    const chooser=p.waitForEvent('filechooser');await click('attach');await (await chooser).setFiles({name,mimeType:mime,buffer:Buffer.from('fictional fixture upload')});
    await p.locator('.live-uploads').filter({hasText:name}).waitFor();
    const submission=p.waitForRequest(r=>r.method()==='POST' && /\/conversations\/[^/]+\/messages$/.test(new URL(r.url()).pathname));
    const beforeFiles=data.generations.size;
    await p.getByLabel('消息',{exact:true}).fill('');await click('send');
    const sent=(await submission).postDataJSON();
    await p.getByLabel('发送消息',{exact:true}).waitFor();
    check('DeepSeek browser sends attachment-only '+name,sent.content==='' && sent.attachment_ids.includes(attachmentId) && data.generations.size===beforeFiles+1);
    await p.unroute('**/api/v1/attachments');
  }
  data.runtime[attachmentAgent]=originalAttachmentRuntime;
  await nav("partners");
  delayNextAgent = true;
  await p.locator("[data-action=partner][data-id=a1]").first().click();
  await click("home");
  await p.waitForTimeout(550);
  check(
    "late navigation response cannot replace newer page",
    (await p.locator(".home").isVisible()) && p.url().endsWith("#home"),
  );
  check(
    "session cookie is not readable by JavaScript",
    await p.evaluate(() => !document.cookie.includes("yanlan_session")),
  );
  await nav("settings");
  check("settings reuses avatar selector and removes duplicate account and gesture entries",(await p.locator('[data-action="profile-avatar"]').count())===1 && !(await p.locator('#app').innerText()).includes('手势锁') && !(await p.locator('#app').innerText()).includes('当前设备已登录'));
  const ordered=await p.locator('#app [data-action="explain-account"],#app [data-action="local-files"],#app [data-action="message-notifications"]').locator("strong").allTextContents();
  check("settings orders devices, local files and notifications",ordered.join('|')==='设备与登录|本机文件|消息通知');
  for(const width of [320,390,768]){await p.setViewportSize({width,height:844});check('compact shared settings fit '+width,await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));}
  await p.setViewportSize({width:390,height:844});
  await p.locator(".application-info > summary").click();
  await p.screenshot({path:'/tmp/yanlan-preview3-settings.png',fullPage:true});
  await p.locator("[data-pwa-install]").waitFor();
  check("formal entry removes acceptance banner", (await p.locator(".prototype-note").count()) === 0);
  check("application info has real install action and no prototype disclaimer",
    !(await p.locator("#app").innerText()).includes("独立原型") &&
    (await p.locator('link[rel="manifest"]').getAttribute("href")) === "/manifest.webmanifest");
  const manifest = await (await fetch(base + "/manifest.webmanifest")).json();
  check("PWA launches connected root with two install icons", manifest.start_url === "/" && manifest.scope === "/" && manifest.icons.length === 2);
  for (const size of [192,512]) {
    const icon = await fetch(base + `/pwa/icon-${size}.png`);
    check(`PWA ${size}px PNG served`, icon.status === 200 && icon.headers.get("content-type") === "image/png");
  }
  const worker = await fetch(base + "/pwa/sw.js");
  await p.evaluate(() => navigator.serviceWorker.ready);
  const cachedDiagnosticPaths = await p.evaluate(async () => { const paths=[];for(const key of await caches.keys()){ const c=await caches.open(key);paths.push(...(await c.keys()).map(r=>new URL(r.url).pathname)); }return paths.sort(); });
  check("worker controls root and caches only four public diagnostic assets, never private data", worker.headers.get("service-worker-allowed") === "/" && JSON.stringify(cachedDiagnosticPaths) === JSON.stringify(["/diagnostics-offline","/diagnostics-offline.js","/diagnostics.css","/diagnostics.js"].sort()));
  await p.evaluate(() => {
    const event = new Event("beforeinstallprompt", {cancelable:true});
    event.prompt = async () => { window.installPromptCalls = (window.installPromptCalls || 0) + 1; };
    event.userChoice = Promise.resolve({outcome:"dismissed"});
    window.dispatchEvent(event);
  });
  await p.locator("[data-pwa-install]").click();
  await p.waitForFunction(() => document.querySelector("[data-pwa-status]").textContent.includes("已取消"));
  check("install invokes browser prompt once and handles cancellation", await p.evaluate(() => window.installPromptCalls === 1));
  await p.locator("[data-pwa-install]").click();
  check("consumed prompt falls back to browser instructions", (await p.locator("[data-pwa-status]").innerText()).includes("浏览器菜单"));
  await p.evaluate(() => window.dispatchEvent(new Event("appinstalled")));
  check("successful installation disables duplicate install", await p.locator("[data-pwa-install]").isDisabled());
  await p.waitForFunction(async () => (await navigator.serviceWorker.getRegistration("/"))?.active?.scriptURL.endsWith("/pwa/sw.js"));
  check("install worker registered for connected root", await p.evaluate(async () => (await navigator.serviceWorker.getRegistration("/"))?.scope === location.origin + "/"));
  for (const width of [320,390,1280]) {
    await p.setViewportSize({width,height:844});
    check(`install page fits ${width}px`, await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth) && await p.locator("[data-pwa-install]").isVisible());
  }
  await nav('settings');await click('storage');
  await p.locator('[data-storage-summary]').waitFor();
  await p.waitForFunction(()=>document.querySelector('[data-storage-summary]')?.textContent.includes('已用'));
  check('storage page reports real numeric usage and explains reference protection',await p.locator('[data-storage-delete][disabled]').count()===1 && await p.locator('[data-storage-delete][disabled]').innerText()==='使用中' && (await p.locator('[data-file=storage-linked]').innerText()).includes('请先删除引用它的聊天'));
  await p.locator('[data-storage-delete]:not([disabled])').click();
  await p.waitForFunction(()=>document.querySelectorAll('[data-storage-delete]').length===1);
  check('storage deletion refreshes quota without touching linked files',data.fixtureStorageFiles.length===1);
  data.conversations.push({id:'purge-fixture',agent_id:'a1',title:'Only fictional archive to delete',status:'active'});data.messages['purge-fixture']=[];data.pref.data.diary_v1.conversations['purge-fixture']={archived:true};
  await nav('chat');await click('archived');await p.locator('[data-action=delete-conversation][data-id="purge-fixture"]').click();await waitUntil(()=>!data.conversations.some(c=>c.id==='purge-fixture'));
  check('archive menu permanently deletes only chosen fixture conversation',!data.conversations.some(c=>c.id==='purge-fixture') && data.conversations.length>0);
  // A dedicated fictional partner avoids disrupting the previous chat/regression fixtures.
  data.agents.push({id:'delete-agent-fixture',name:'待删除的虚构伙伴',status:'active',configuration_state:'ready'});
  data.profiles['delete-agent-fixture']={system_prompt:'fictional',avatar_emoji:'☆'};
  data.settings['delete-agent-fixture']={memory:'off',tools:{}};data.links['delete-agent-fixture']=[];
  data.conversations.push({id:'delete-agent-chat',agent_id:'delete-agent-fixture',title:'虚构级联聊天',status:'active'});data.messages['delete-agent-chat']=[];
  await nav('partners');
  await p.locator('.partner-wheel [data-action=delete-partner][data-id=delete-agent-fixture]').scrollIntoViewIfNeeded();
  await p.locator('.partner-wheel [data-action=delete-partner][data-id=delete-agent-fixture]').click();
  await waitUntil(()=>!data.agents.some(a=>a.id==='delete-agent-fixture'));
  await p.waitForFunction(()=>!document.querySelector('[data-action=delete-partner][data-id=delete-agent-fixture]'));
  check('partner wheel deletes its partner and chats without touching other partners',!data.conversations.some(c=>c.id==='delete-agent-chat') && data.agents.some(a=>a.id==='a1') && data.agents.some(a=>a.id==='a2'));
  await nav('chat');await p.locator('[data-action=archived]').waitFor();check('deleted partner chat is absent from conversation list',!await p.locator('[data-action=open-chat][data-id=delete-agent-chat]').count());
  await nav("settings");
  await Promise.all([p.waitForEvent('domcontentloaded'), click("live-logout")]);
  await p.locator("#live-login").waitFor();
  await p.locator('#yl-splash').waitFor({state:'detached'});
  check('logout removes private recall DOM and leaves no persisted recall body',await p.evaluate(()=>!document.body.textContent.includes('FROZEN_PRIVATE_FIXTURE')&&!JSON.stringify({...localStorage,...sessionStorage}).includes('FROZEN_PRIVATE_FIXTURE')));
  await p.locator("#live-login").waitFor();
  check(
    "logout clears private screens and session drafts",
    !(await p.locator("body").innerText()).includes("旧消息正文") &&
      (await p.evaluate(
        () => !sessionStorage.getItem("yanlan.diary.live.drafts.v1"),
      )),
  );
  const protectedResponse = await fetch(base + "/api/v1/agents");
  check(
    "unauthenticated proxy request cannot read agents",
    protectedResponse.status === 401,
  );
  await p.locator("[name=username]").fill("fixture-user");
  await p.locator("[name=password]").fill("fixture-password");
  await p.locator("#live-login button").click();
  await p.locator(".conversation").waitFor();
  logged = false;
  // Trigger concurrent expiry reads directly: a legitimate automatic 401 can remove
  // the navigation button before Playwright clicks it.
  await p.evaluate(() =>
    Promise.allSettled([
      window.YanlanDiaryLive.api("/agents"),
      window.YanlanDiaryLive.api("/mcp-servers"),
    ]),
  );
  await p.locator("#live-login").waitFor();
  check(
    "concurrent expired-session reads return to one cleared login",
    (await p.locator("#live-login").count()) === 1 &&
      (await p.locator(".message-text").count()) === 0,
  );
  if (touchAudit) {
    console.log(JSON.stringify({touchscreen_audit:true,
      activations:touchActions.length, trusted:touchActions.filter(a => a.trusted).length,
      actions:[...new Set(touchActions.map(a => a.action))].sort()}));
  }
  check("no browser errors", errors.length === 0);
  console.log(
    JSON.stringify(
      { passed: checked.length, checks: checked, errors },
      null,
      2,
    ),
  );
}
try {
  await checkBrowser();
} finally {
  await browser.close();
  server.closeAllConnections();
  backend.closeAllConnections();
  await Promise.all([
    new Promise((r) => server.close(r)),
    new Promise((r) => backend.close(r)),
  ]);
  for (const t of timers) clearTimeout(t);
}
