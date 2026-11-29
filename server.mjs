#!/usr/bin/env node
// x402-data-mcp: minimal MCP (stdio) server exposing an x402 pay-per-call data API.
// Zero dependencies. Requires Node 18+ (global fetch).
const BASE = (process.env.X402_BASE || "http://186.244.245.80/x402").replace(/\/$/, "");

const TOOLS = {
  x402_health: {
    path: "/free/health",
    price: "free",
    title: "Service health",
    desc: "Liveness and configuration of the x402 data API. Free.",
  },
  x402_payment_requirements: {
    path: null,
    price: "free",
    title: "Get payment requirements",
    desc: "Returns the x402 v2 payment challenge (base64 PAYMENT-REQUIRED decoded) for a paid tool, so an x402-capable client can sign an EIP-3009 authorization.",
  },
  crypto_snapshot: {
    path: "/api/crypto/snapshot",
    price: "0.001",
    title: "Crypto price snapshot",
    desc: "BTC/ETH/SOL/BNB/BASE spot price + 24h change from CoinGecko, normalized. Price: 0.001 USDC on Base (eip155:8453).",
  },
  crypto_fear_greed: {
    path: "/api/crypto/fear-greed",
    price: "0.001",
    title: "Fear & Greed index",
    desc: "Current crypto Fear & Greed value and classification (alternative.me). Price: 0.001 USDC on Base.",
  },
  crypto_news: {
    path: "/api/news/crypto",
    price: "0.002",
    title: "Crypto headlines (24h)",
    desc: "Up to 12 crypto headlines from the last 24h (Google News RSS). Price: 0.002 USDC on Base.",
  },
};

function text(t) {
  return { content: [{ type: "text", text: typeof t === "string" ? t : JSON.stringify(t, null, 2) }], isError: false };
}
function errText(t) {
  return { content: [{ type: "text", text: String(t) }], isError: true };
}

async function get(path, sig) {
  const headers = { "user-agent": "x402-data-mcp/0.1" };
  if (sig) headers["PAYMENT-SIGNATURE"] = sig;
  const r = await fetch(BASE + path, { headers });
  const body = await r.text();
  let json = null;
  try { json = JSON.parse(body); } catch (_) {}
  return { status: r.status, payReq: r.headers.get("payment-required"), payRes: r.headers.get("payment-response"), body, json };
}

function challenge(result, toolName) {
  let decoded = null;
  if (result.payReq) {
    try { decoded = JSON.parse(Buffer.from(result.payReq, "base64").toString("utf8")); } catch (_) {}
  }
  return text({
    status: "payment_required",
    http_status: result.status,
    tool: toolName,
    how_to_pay: [
      "1. Take accepts[0] from payment_required (scheme=exact, network=eip155:8453, asset=USDC).",
      "2. Sign an EIP-3009 TransferWithAuthorization for `amount` to `payTo`, validBefore ~now+600.",
      "3. Build {x402Version:2, accepted:accepts[0], payload:{signature, authorization}} and base64-encode it.",
      "4. Call the same tool again with payment_signature set to that base64 string.",
    ],
    payment_required: decoded || result.body,
  });
}

async function callTool(name, args) {
  const tool = TOOLS[name];
  if (!tool) return errText(`unknown tool: ${name}`);
  const sig = args && typeof args.payment_signature === "string" ? args.payment_signature : undefined;

  if (name === "x402_payment_requirements") {
    const target = (args && args.tool) || "crypto_snapshot";
    const t = TOOLS[target];
    if (!t || !t.path) return errText(`no paid endpoint for tool: ${target}`);
    const r = await get(t.path, undefined);
    return challenge(r, target);
  }

  if (name === "x402_health") {
    const r = await get("/free/health");
    return r.status === 200 ? text(r.json || r.body) : errText(`HTTP ${r.status}: ${r.body}`);
  }

  const r = await get(tool.path, sig);
  if (r.status === 200) {
    return text({ paid: true, settlement: r.payRes ? JSON.parse(Buffer.from(r.payRes, "base64").toString("utf8")) : null, data: r.json || r.body });
  }
  if (r.status === 402) return challenge(r, name);
  return errText(`HTTP ${r.status}: ${r.body.slice(0, 400)}`);
}

// ---------- JSON-RPC over stdio ----------
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

const SERVER_INFO = { name: "x402-data", version: "0.1.0" };

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === "initialize") {
    return send({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: (params && params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
  }
  if (method === "notifications/initialized" || method === "initialized") return; // no reply
  if (method === "ping") return send({ jsonrpc: "2.0", id, result: {} });
  if (method === "tools/list") {
    const tools = Object.entries(TOOLS).map(([name, t]) => ({
      name,
      description: `${t.title} — ${t.desc} [price: ${t.price}]`,
      inputSchema: name === "x402_payment_requirements"
        ? { type: "object", properties: { tool: { type: "string", enum: ["crypto_snapshot", "crypto_fear_greed", "crypto_news"] } }, required: [] }
        : { type: "object", properties: { payment_signature: { type: "string", description: "base64 x402 PaymentPayload (omit to get the payment challenge)" } }, required: [] },
    }));
    return send({ jsonrpc: "2.0", id, result: { tools } });
  }
  if (method === "tools/call") {
    try {
      const out = await callTool(params && params.name, (params && params.arguments) || {});
      return send({ jsonrpc: "2.0", id, result: out });
    } catch (e) {
      return send({ jsonrpc: "2.0", id, result: errText(String(e && e.message || e)) });
    }
  }
  if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { continue; }
    pending++;
    Promise.resolve(handle(msg)).catch(() => {}).finally(() => {
      pending--;
      if (ended && pending === 0) process.exit(0);
    });
  }
});
let pending = 0;
let ended = false;
process.stdin.on("end", () => { ended = true; if (pending === 0) process.exit(0); });
