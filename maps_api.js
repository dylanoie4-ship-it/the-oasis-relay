// The OASIS VR - AI Maps REST API (list, get, upload, report, owner remove)
const fs = require("fs");
const crypto = require("crypto");

const STORE_PATH = process.env.OASIS_MAPS_STORE || "/tmp/oasis_ai_maps.json";
const REPORT_HIDE_THRESHOLD = parseInt(process.env.OASIS_REPORT_HIDE_THRESHOLD || "5", 10);
const TURSO_URL = (process.env.TURSO_DB_URL || "").replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN || "";

// Exact parity with FOasisContentFilter in OasisAIMapCreator.cpp
const BLOCKED_CATEGORIES = [
  {
    cat: "Profanity",
    words: ["fuck", "shit", "bitch", "cunt", "asshole", "bastard", "dick", "cock", "pussy", "motherfucker", "bullshit", "whore", "slut"]
  },
  {
    cat: "HateSpeech",
    words: ["nigger", "nigga", "faggot", "fag", "retard", "kike", "spic", "chink", "wetback", "tranny", "nazi", "hitler", "kkk"]
  },
  {
    cat: "Sexual",
    words: ["porn", "hentai", "nsfw", "xxx", "nude", "naked", "sex", "erotic", "boobs", "tits", "penis", "vagina", "orgasm", "stripper", "rape", "molest"]
  },
  {
    cat: "Extremism",
    words: ["terrorist", "terrorism", "isis", "alqaeda", "schoolshooter", "massshooting", "suicide", "killmyself", "kys", "bombthreat", "jihad", "genocide"]
  }
];

function normalizeForFilter(raw) {
  if (typeof raw !== "string") return "";
  const leet = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i" };
  let out = "";
  let prev = "";
  for (const ch of raw.toLowerCase()) {
    const mapped = leet[ch] || ch;
    if (mapped >= "a" && mapped <= "z") {
      if (mapped !== prev) {
        out += mapped;
        prev = mapped;
      }
    }
  }
  return out;
}

function normalizeSpacedWords(raw) {
  if (typeof raw !== "string") return [];
  const leet = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", "$": "s", "!": "i" };
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9@$!\s]/g, " ");
  return cleaned.split(/\s+/).filter(Boolean).map((w) => {
    let out = "";
    let prev = "";
    for (const ch of w) {
      const m = leet[ch] || ch;
      if (m >= "a" && m <= "z" && m !== prev) { out += m; prev = m; }
    }
    return out;
  });
}

function checkContentFilter(text) {
  if (!text || typeof text !== "string") return { ok: true };
  const squashed = normalizeForFilter(text);
  const words = normalizeSpacedWords(text);
  for (const group of BLOCKED_CATEGORIES) {
    for (const bad of group.words) {
      // Collapse repeated letters in bad word too so "asshole" -> "ashole" matches squashed
      let badSq = "";
      let prev = "";
      for (const c of bad) { if (c !== prev) { badSq += c; prev = c; } }
      if (badSq.length >= 4 && squashed.includes(badSq)) {
        return { ok: false, category: group.cat, reason: `Blocked (${group.cat}): inappropriate content is not allowed.` };
      }
      if (words.includes(badSq)) {
        return { ok: false, category: group.cat, reason: `Blocked (${group.cat}): inappropriate content is not allowed.` };
      }
    }
  }
  return { ok: true };
}

function sanitize(s, maxLen = 128) {
  if (typeof s !== "string") return "";
  return s.replace(/[\r\n\t]/g, " ").trim().slice(0, maxLen);
}

let mapsById = new Map();

function loadLocalStore() {
  try {
    if (fs.existsSync(STORE_PATH)) {
      const arr = JSON.parse(fs.readFileSync(STORE_PATH, "utf8"));
      if (Array.isArray(arr)) {
        mapsById = new Map(arr.map((m) => [m.id, m]));
      }
    }
  } catch (e) {
    console.error("[maps_api] Failed to load local store:", e.message);
  }
}

function saveLocalStore() {
  try {
    fs.writeFileSync(STORE_PATH, JSON.stringify(Array.from(mapsById.values())), "utf8");
  } catch (e) {
    console.error("[maps_api] Failed to save local store:", e.message);
  }
}

async function tursoExec(sql, args = []) {
  if (!TURSO_URL || !TURSO_TOKEN) return null;
  const res = await fetch(`${TURSO_URL}/v2/pipeline`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${TURSO_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      requests: [
        { type: "execute", stmt: { sql, args: args.map((v) => ({ type: typeof v === "number" ? "integer" : "text", value: String(v) })) } },
        { type: "close" }
      ]
    })
  });
  if (!res.ok) throw new Error(`Turso HTTP ${res.status}`);
  return res.json();
}

async function initStore() {
  loadLocalStore();
  if (TURSO_URL && TURSO_TOKEN) {
    try {
      await tursoExec(`CREATE TABLE IF NOT EXISTS oasis_ai_maps (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        author TEXT NOT NULL,
        seed INTEGER NOT NULL,
        params_json TEXT NOT NULL,
        report_count INTEGER NOT NULL DEFAULT 0,
        hidden INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )`);
      const data = await tursoExec(`SELECT id, name, prompt, author, seed, params_json, report_count, hidden, created_at FROM oasis_ai_maps ORDER BY created_at DESC LIMIT 200`);
      const rows = data?.results?.[0]?.response?.result?.rows || [];
      for (const r of rows) {
        const m = {
          id: r[0].value,
          name: r[1].value,
          prompt: r[2].value,
          author: r[3].value,
          seed: parseInt(r[4].value, 10) || 0,
          params: JSON.parse(r[5].value || "{}"),
          reportCount: parseInt(r[6].value, 10) || 0,
          hidden: parseInt(r[7].value, 10) === 1,
          createdAt: r[8].value
        };
        mapsById.set(m.id, m);
      }
      saveLocalStore();
      console.log(`[maps_api] Loaded ${mapsById.size} maps from Turso`);
    } catch (e) {
      console.error("[maps_api] Turso init failed, using local fallback:", e.message);
    }
  }
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function send(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  });
  res.end(JSON.stringify(obj));
}

async function handleMapsRequest(req, res) {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;

  if (!path.startsWith("/api/maps")) return false;

  if (req.method === "OPTIONS") {
    send(res, 204, {});
    return true;
  }

  // GET /api/maps -> list visible maps
  if (req.method === "GET" && (path === "/api/maps" || path === "/api/maps/")) {
    const visible = Array.from(mapsById.values())
      .filter((m) => !m.hidden && (m.reportCount || 0) < REPORT_HIDE_THRESHOLD)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, 100);
    send(res, 200, { ok: true, count: visible.length, hideThreshold: REPORT_HIDE_THRESHOLD, maps: visible });
    return true;
  }

  // POST /api/maps -> upload new AI map (re-runs content filter server-side!)
  if (req.method === "POST" && (path === "/api/maps" || path === "/api/maps/")) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      send(res, 400, { ok: false, error: e.message });
      return true;
    }

    const prompt = sanitize(body.prompt, 240);
    const name = sanitize(body.name || prompt, 64) || "Untitled AI Map";
    const author = sanitize(body.author || "QuestPlayer", 40) || "QuestPlayer";
    const description = sanitize(body.description || "", 200);
    const seed = Number.isFinite(Number(body.seed)) ? Math.floor(Number(body.seed)) : Math.floor(Math.random() * 999999);
    const params = (body.params && typeof body.params === "object") ? body.params : {};

    if (!prompt) {
      send(res, 400, { ok: false, error: "prompt_required" });
      return true;
    }

    // Server-side content filter (never trusts the client!)
    for (const [label, val] of [["prompt", prompt], ["name", name], ["author", author], ["description", description]]) {
      const f = checkContentFilter(val);
      if (!f.ok) {
        send(res, 400, { ok: false, error: "content_filtered", field: label, category: f.category, message: f.reason });
        return true;
      }
    }

    const id = sanitize(body.id, 48) || `aimap_${crypto.randomBytes(6).toString("hex")}`;
    const entry = {
      id,
      name,
      prompt,
      author,
      description,
      seed,
      params,
      reportCount: 0,
      hidden: false,
      createdAt: new Date().toISOString()
    };

    mapsById.set(id, entry);
    saveLocalStore();

    if (TURSO_URL && TURSO_TOKEN) {
      tursoExec(
        `INSERT OR REPLACE INTO oasis_ai_maps (id, name, prompt, author, seed, params_json, report_count, hidden, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`,
        [id, name, prompt, author, seed, JSON.stringify(params), entry.createdAt]
      ).catch((e) => console.error("[maps_api] Turso insert err:", e.message));
    }

    send(res, 201, { ok: true, map: entry });
    return true;
  }

  // POST /api/maps/:id/report -> increment report count & auto-hide at threshold
  const reportMatch = path.match(/^\/api\/maps\/([^/]+)\/report\/?$/);
  if (req.method === "POST" && reportMatch) {
    const id = decodeURIComponent(reportMatch[1]);
    const entry = mapsById.get(id);
    if (!entry) {
      send(res, 404, { ok: false, error: "map_not_found" });
      return true;
    }
    entry.reportCount = (entry.reportCount || 0) + 1;
    if (entry.reportCount >= REPORT_HIDE_THRESHOLD) {
      entry.hidden = true;
    }
    saveLocalStore();
    if (TURSO_URL && TURSO_TOKEN) {
      tursoExec(
        `UPDATE oasis_ai_maps SET report_count = ?, hidden = ? WHERE id = ?`,
        [entry.reportCount, entry.hidden ? 1 : 0, id]
      ).catch((e) => console.error("[maps_api] Turso report err:", e.message));
    }
    send(res, 200, { ok: true, id, reportCount: entry.reportCount, hidden: entry.hidden });
    return true;
  }

  // GET /api/maps/:id -> fetch single map
  const idMatch = path.match(/^\/api\/maps\/([^/]+)\/?$/);
  if (req.method === "GET" && idMatch) {
    const id = decodeURIComponent(idMatch[1]);
    const entry = mapsById.get(id);
    if (!entry || entry.hidden) {
      send(res, 404, { ok: false, error: "map_not_found" });
      return true;
    }
    send(res, 200, { ok: true, map: entry });
    return true;
  }

  // DELETE /api/maps/:id -> Owner-authenticated removal using server-side secret ONLY
  if (req.method === "DELETE" && idMatch) {
    const expected = process.env.OASIS_OWNER_PASSCODE || "";
    if (!expected) {
      send(res, 503, { ok: false, error: "owner_auth_not_configured", message: "Set OASIS_OWNER_PASSCODE on the Render server to enable remote owner removal." });
      return true;
    }
    const auth = req.headers["authorization"] || "";
    const provided = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const aBuf = Buffer.from(provided);
    const eBuf = Buffer.from(expected);
    if (aBuf.length !== eBuf.length || !crypto.timingSafeEqual(aBuf, eBuf)) {
      send(res, 403, { ok: false, error: "forbidden", message: "Invalid owner token." });
      return true;
    }
    const id = decodeURIComponent(idMatch[1]);
    if (!mapsById.has(id)) {
      send(res, 404, { ok: false, error: "map_not_found" });
      return true;
    }
    mapsById.delete(id);
    saveLocalStore();
    if (TURSO_URL && TURSO_TOKEN) {
      tursoExec(`DELETE FROM oasis_ai_maps WHERE id = ?`, [id]).catch((e) => console.error("[maps_api] Turso delete err:", e.message));
    }
    send(res, 200, { ok: true, deleted: id });
    return true;
  }

  send(res, 404, { ok: false, error: "not_found" });
  return true;
}

module.exports = { initStore, handleMapsRequest, checkContentFilter };
