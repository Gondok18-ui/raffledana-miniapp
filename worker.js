// RaffleDana Mini App bridge — Cloudflare Worker.
//
// Purpose: let the RaffleDana Telegram Mini App complete actions (check-in,
// quiz, membership check, join) WITHOUT closing, by talking to this worker.
// The Telegram bot stays the single source of truth: it polls /pull for
// queued actions, applies them to its own state, and posts results to /done.
//
// Required setup (Cloudflare dashboard):
//   - KV namespace bound to this worker with the variable name: RD
//   - Secret variables: BOT_TOKEN (the RaffleDana bot token),
//                       SYNC_KEY  (a random string shared with the bot)
//
// Endpoints:
//   POST /act    {initData, action}        -> {ok, id}     (from the Mini App)
//   POST /result {initData, id}            -> {status, reply, snap}
//   GET  /pull?key=SYNC_KEY                -> {ok, items}  (bot polls this)
//   POST /done   {key, results:[...]}      -> {ok}         (bot posts results)

const TTL = 900; // seconds to keep queued actions and results

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

async function hmac(keyBytes, msgStr) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msgStr));
  return new Uint8Array(sig);
}

function toHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Validates Telegram WebApp initData against the bot token.
// Returns the Telegram user object, or null when invalid/expired.
export async function validateInitData(initData, botToken) {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    const pairs = [];
    for (const [k, v] of params.entries()) {
      if (k !== "hash") pairs.push(k + "=" + v);
    }
    pairs.sort();
    const dataCheckString = pairs.join("\n");
    const secret = await hmac(new TextEncoder().encode("WebAppData"), botToken);
    const check = toHex(await hmac(secret, dataCheckString));
    if (check !== hash.toLowerCase()) return null;
    const authDate = parseInt(params.get("auth_date") || "0", 10);
    if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 3600) return null;
    return JSON.parse(params.get("user") || "null");
  } catch (e) {
    return null;
  }
}

async function readQueue(env) {
  try {
    const q = JSON.parse((await env.RD.get("queue")) || "[]");
    return Array.isArray(q) ? q : [];
  } catch (e) {
    return [];
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

    if (url.pathname === "/" && req.method === "GET") {
      return new Response("RaffleDana bridge OK", { headers: CORS });
    }

    // ---- Mini App: queue an action --------------------------------------
    if (url.pathname === "/act" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || !body.initData || !body.action) return json({ ok: false }, 400);
      const user = await validateInitData(body.initData, env.BOT_TOKEN);
      if (!user || !user.id) return json({ ok: false, error: "bad initData" }, 403);
      const id = crypto.randomUUID();
      const record = {
        uid: user.id,
        name: user.first_name || "Teman",
        username: user.username || null,
        action: body.action,
        ts: Date.now(),
      };
      await env.RD.put("act:" + id, JSON.stringify(record), { expirationTtl: TTL });
      const queue = await readQueue(env);
      queue.push(id);
      while (queue.length > 200) queue.shift();
      await env.RD.put("queue", JSON.stringify(queue));
      return json({ ok: true, id });
    }

    // ---- Mini App: poll for the result of an action ---------------------
    if (url.pathname === "/result" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || !body.initData || !body.id) return json({ ok: false }, 400);
      const user = await validateInitData(body.initData, env.BOT_TOKEN);
      if (!user || !user.id) return json({ ok: false, error: "bad initData" }, 403);
      const actRaw = await env.RD.get("act:" + body.id);
      if (actRaw) {
        const act = JSON.parse(actRaw);
        if (act.uid !== user.id) return json({ ok: false, error: "not yours" }, 403);
      }
      const resRaw = await env.RD.get("res:" + body.id);
      if (resRaw) {
        const res = JSON.parse(resRaw);
        return json({ status: "done", reply: res.reply, snap: res.snap });
      }
      if (actRaw) return json({ status: "pending" });
      return json({ status: "gone" });
    }

    // ---- Bot: pull queued actions ---------------------------------------
    if (url.pathname === "/pull" && req.method === "GET") {
      if (!env.SYNC_KEY || url.searchParams.get("key") !== env.SYNC_KEY) {
        return json({ ok: false }, 403);
      }
      const queue = await readQueue(env);
      const items = [];
      for (const id of queue.slice(0, 20)) {
        const raw = await env.RD.get("act:" + id);
        if (raw) items.push({ id, ...JSON.parse(raw) });
      }
      return json({ ok: true, items });
    }

    // ---- Bot: post results ------------------------------------------------
    if (url.pathname === "/done" && req.method === "POST") {
      const body = await req.json().catch(() => null);
      if (!body || !env.SYNC_KEY || body.key !== env.SYNC_KEY) {
        return json({ ok: false }, 403);
      }
      const doneIds = new Set();
      for (const r of body.results || []) {
        if (!r || !r.id) continue;
        await env.RD.put("res:" + r.id,
                         JSON.stringify({ reply: r.reply || "", snap: r.snap || null }),
                         { expirationTtl: TTL });
        await env.RD.delete("act:" + r.id);
        doneIds.add(r.id);
      }
      if (doneIds.size) {
        const queue = (await readQueue(env)).filter((id) => !doneIds.has(id));
        await env.RD.put("queue", JSON.stringify(queue));
      }
      return json({ ok: true });
    }

    return json({ ok: false, error: "not found" }, 404);
  },
};
