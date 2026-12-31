// The OASIS VR - AI Prompt-to-Map Generator Endpoint (POST /mapgen)
const { checkContentFilter } = require("./maps_api");

const ALLOWED_BIOMES = new Set(["grass", "snow", "desert", "island", "lava", "city", "space", "forest"]);
const ALLOWED_TERRAINS = new Set(["flat", "hills", "mountains"]);
const ALLOWED_WATERS = new Set(["none", "lake", "ocean", "river", "lava_sea"]);
const ALLOWED_TIMES = new Set(["day", "sunset", "night"]);
const ALLOWED_WEATHERS = new Set(["clear", "rain", "snow", "fog"]);
const ALLOWED_MODES = new Set(["explore", "pvp", "obby", "race"]);
const ALLOWED_VEHICLES = new Set(["car", "racecar", "truck", "boat", "helicopter", "plane", "jet", "spaceship"]);
const ALLOWED_MATERIALS = new Set([
  "stone", "wood", "brick", "concrete", "glass", "metal", "gold",
  "snow", "sand", "grass", "lava", "crystal", "scifi", "water",
  "neon", "marble", "dark_marble", "asphalt", "fabric"
]);

const ALLOWED_TYPES = new Set([
  // Buildings
  "house", "cabin", "skyscraper", "tower", "castle", "pyramid", "temple", "barn", "shop",
  "stadium", "dome", "lighthouse", "arch", "bridge", "gate", "ruins", "tent", "igloo", "pagoda", "hangar", "windmill",
  // Terrain & Nature
  "mountain_peak", "rock", "boulder", "crystal", "tree_pine", "tree_oak", "tree_palm", "cactus",
  "bush", "mushroom", "volcano", "island_mound", "iceberg", "waterfall",
  // Water
  "pond", "pool", "fountain",
  // Props & Interiors
  "table", "chair", "bench", "crate", "barrel", "fence", "wall", "pillar", "statue", "cross",
  "sign", "flag", "campfire", "torch", "lamp_post", "neon_ring", "portal_ring", "ramp",
  "jump_pad", "platform", "stairs", "goal_post", "target", "spaceship_pad",
  // Vehicles (static prop)
  "car_prop", "boat_prop", "plane_prop", "rocket",
  // Lights
  "street_light", "beacon", "crystal_light",
  // Primitives
  "box", "cylinder", "sphere", "cone", "torus", "wedge"
]);

// Simple per-IP sliding-window rate limiter (12/min, 60/hr)
const rateBuckets = new Map();
function checkRateLimit(ip) {
  const now = Date.now();
  let b = rateBuckets.get(ip);
  if (!b) {
    b = { min: [], hr: [] };
    rateBuckets.set(ip, b);
  }
  b.min = b.min.filter((t) => now - t < 60_000);
  b.hr = b.hr.filter((t) => now - t < 3_600_000);
  if (b.min.length >= 12) return { ok: false, retryAfter: 10 };
  if (b.hr.length >= 60) return { ok: false, retryAfter: 60 };
  b.min.push(now);
  b.hr.push(now);
  if (rateBuckets.size > 2000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.hr.length === 0) rateBuckets.delete(k);
    }
  }
  return { ok: true };
}

function sendJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  });
  res.end(JSON.stringify(obj));
}

function readBody(req, maxBytes = 8192) {
  return new Promise((resolve, reject) => {
    let data = "";
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(new Error("body_too_large"));
        req.destroy();
        return;
      }
      data += chunk.toString("utf8");
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sanitizeHexColor(c, fallback = "#C8C8C8") {
  if (typeof c === "string") {
    const m = c.trim().match(/^#?([0-9a-fA-F]{6})$/);
    if (m) return "#" + m[1].toUpperCase();
  }
  return fallback;
}

function sanitizeStr(s, maxLen = 48) {
  if (typeof s !== "string") return "";
  return s.replace(/[\r\n\t]/g, " ").trim().slice(0, maxLen);
}

const SYSTEM_PROMPT = `You are an expert 3D VR level designer for The OASIS VR (Meta Quest 3).
Given a player's map prompt, return ONLY a single valid JSON object describing a rich, recognizable, playable 3D map.
No markdown, no commentary, ONLY JSON.

Schema:
{
  "title": "Short evocative title (max 36 chars)",
  "biome": "grass|snow|desert|island|lava|city|space|forest",
  "terrain": "flat|hills|mountains",
  "water": "none|lake|ocean|river|lava_sea",
  "timeOfDay": "day|sunset|night",
  "weather": "clear|rain|snow|fog",
  "gameMode": "explore|pvp|obby|race",
  "treeDensity": 0.0 to 1.0,
  "vehicles": [
    { "kind": "car|racecar|truck|boat|helicopter|plane|jet|spaceship", "color": "#RRGGBB", "count": 1 }
  ],
  "objects": [
    {
      "type": "<from allowed catalog>",
      "x": -40 to 40 (meters from center),
      "y": -40 to 40 (meters from center),
      "z": 0 to 20 (meters above ground),
      "yaw": 0 to 360 (degrees),
      "sx": 0.5 to 6.0,
      "sy": 0.5 to 6.0,
      "sz": 0.5 to 6.0,
      "color": "#RRGGBB",
      "material": "stone|wood|brick|concrete|glass|metal|gold|snow|sand|grass|lava|crystal|scifi|water|neon|marble|dark_marble|asphalt|fabric",
      "count": 1 to 6
    }
  ]
}

Allowed object types:
Buildings: house, cabin, skyscraper, tower, castle, pyramid, temple, barn, shop, stadium, dome, lighthouse, arch, bridge, gate, ruins, tent, igloo, pagoda, hangar, windmill
Nature/Terrain: mountain_peak, rock, boulder, crystal, tree_pine, tree_oak, tree_palm, cactus, bush, mushroom, volcano, island_mound, iceberg, waterfall
Water: pond, pool, fountain
Props/Interiors: table, chair, bench, crate, barrel, fence, wall, pillar, statue, cross, sign, flag, campfire, torch, lamp_post, neon_ring, portal_ring, ramp, jump_pad, platform, stairs, goal_post, target, spaceship_pad
Vehicles (static props): car_prop, boat_prop, plane_prop, rocket
Lights: street_light, beacon, crystal_light
Primitives: box, cylinder, sphere, cone, torus, wedge

Design rules:
1. Generate 16 to 38 well-composed objects that truly match the prompt's theme, layout, and mood.
2. Keep spawn center (x between -4 and 4, y between -4 and 4) clear of solid structures so the player spawns cleanly.
3. Arrange landmarks, paths, clusters, and focal points thoughtfully (e.g., village around a fountain, stadium with goal_posts and benches, space station with domes, rockets, neon_rings, spaceship_pads).
4. Include drivable vehicles in "vehicles" (0 to 3 entries) whenever the prompt mentions or fits cars, boats, planes, jets, helicopters, trucks, or spaceships.
5. Keep content family-friendly and safe for all players.`;

function extractJsonObject(rawText) {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {}
  }
  return null;
}

function normalizePlan(raw, fallbackTitle) {
  if (!raw || typeof raw !== "object") return null;

  const titleRaw = sanitizeStr(raw.title || fallbackTitle || "AI World", 40);
  const titleFilter = checkContentFilter(titleRaw);
  const title = titleFilter.ok && titleRaw ? titleRaw : "AI World";

  const biome = ALLOWED_BIOMES.has(String(raw.biome || "").toLowerCase())
    ? String(raw.biome).toLowerCase() : "grass";
  const terrain = ALLOWED_TERRAINS.has(String(raw.terrain || "").toLowerCase())
    ? String(raw.terrain).toLowerCase() : "hills";
  const water = ALLOWED_WATERS.has(String(raw.water || "").toLowerCase())
    ? String(raw.water).toLowerCase() : "none";
  const timeOfDay = ALLOWED_TIMES.has(String(raw.timeOfDay || "").toLowerCase())
    ? String(raw.timeOfDay).toLowerCase() : "day";
  const weather = ALLOWED_WEATHERS.has(String(raw.weather || "").toLowerCase())
    ? String(raw.weather).toLowerCase() : "clear";
  const gameMode = ALLOWED_MODES.has(String(raw.gameMode || "").toLowerCase())
    ? String(raw.gameMode).toLowerCase() : "explore";
  const treeDensity = clampNum(raw.treeDensity, 0, 1, 0.35);

  const vehicles = [];
  if (Array.isArray(raw.vehicles)) {
    for (const v of raw.vehicles.slice(0, 4)) {
      if (!v || typeof v !== "object") continue;
      const kind = String(v.kind || "").toLowerCase();
      if (!ALLOWED_VEHICLES.has(kind)) continue;
      vehicles.push({
        kind,
        color: sanitizeHexColor(v.color, "#E02420"),
        count: Math.round(clampNum(v.count, 1, 3, 1))
      });
    }
  }

  const objects = [];
  if (Array.isArray(raw.objects)) {
    for (const o of raw.objects.slice(0, 48)) {
      if (!o || typeof o !== "object") continue;
      let type = String(o.type || "").toLowerCase().trim().replace(/\s+/g, "_");
      if (!ALLOWED_TYPES.has(type)) {
        // Map common synonyms so great LLM ideas aren't dropped
        if (type.includes("tree") || type.includes("pine")) type = "tree_pine";
        else if (type.includes("palm")) type = "tree_palm";
        else if (type.includes("house") || type.includes("cottage") || type.includes("hut")) type = "house";
        else if (type.includes("tower") || type.includes("spire")) type = "tower";
        else if (type.includes("building") || type.includes("office")) type = "skyscraper";
        else if (type.includes("water") || type.includes("lake") || type.includes("oasis")) type = "pond";
        else if (type.includes("light") || type.includes("lamp")) type = "lamp_post";
        else if (type.includes("car") || type.includes("vehicle")) type = "car_prop";
        else if (type.includes("ship") || type.includes("boat")) type = "boat_prop";
        else if (type.includes("rock") || type.includes("stone") || type.includes("cliff")) type = "boulder";
        else type = "box";
      }
      let x = clampNum(o.x, -45, 45, 10);
      let y = clampNum(o.y, -45, 45, 0);
      const z = clampNum(o.z, 0, 22, 0);
      // Keep spawn area (radius 4m) clear
      if (Math.hypot(x, y) < 4.2 && z < 3.0) {
        const ang = Math.atan2(y || 0.1, x || 1);
        x = Math.cos(ang) * 6.0;
        y = Math.sin(ang) * 6.0;
      }
      const mat = ALLOWED_MATERIALS.has(String(o.material || "").toLowerCase())
        ? String(o.material).toLowerCase() : "stone";
      objects.push({
        type,
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        z: Math.round(z * 10) / 10,
        yaw: Math.round(clampNum(o.yaw, 0, 360, 0)),
        sx: Math.round(clampNum(o.sx, 0.35, 8.0, 1.0) * 100) / 100,
        sy: Math.round(clampNum(o.sy, 0.35, 8.0, 1.0) * 100) / 100,
        sz: Math.round(clampNum(o.sz, 0.35, 8.0, 1.0) * 100) / 100,
        color: sanitizeHexColor(o.color, "#C8C8C8"),
        material: mat,
        count: Math.round(clampNum(o.count, 1, 6, 1))
      });
    }
  }

  if (objects.length === 0) return null;
  return { title, biome, terrain, water, timeOfDay, weather, gameMode, treeDensity, vehicles, objects };
}

async function callLlmForMap(prompt, optionalTitle) {
  const apiKey = process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || "";
  const apiUrl = process.env.LLM_API_URL || (apiKey
    ? "https://api.openai.com/v1/chat/completions"
    : "https://text.pollinations.ai/openai");
  const model = process.env.LLM_MODEL || (apiKey ? "gpt-4o-mini" : "openai");

  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const userMsg = optionalTitle
    ? `Map title hint: "${optionalTitle}". Build this VR world: ${prompt}`
    : `Build this VR world: ${prompt}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16000);
  try {
    const resp = await fetch(apiUrl, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.7,
        max_tokens: 2200,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userMsg }
        ]
      })
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => "");
      throw new Error(`llm_http_${resp.status}: ${errTxt.slice(0, 160)}`);
    }
    const data = await resp.json();
    const content = data?.choices?.[0]?.message?.content || "";
    const parsed = extractJsonObject(content);
    const plan = normalizePlan(parsed, optionalTitle);
    if (!plan) throw new Error("llm_invalid_plan_json");
    return { plan, model: data?.model || model };
  } finally {
    clearTimeout(timer);
  }
}

async function handleMapGenRequest(req, res) {
  const urlObj = new URL(req.url, "http://localhost");
  const path = urlObj.pathname;
  if (path !== "/mapgen" && path !== "/api/mapgen") return false;

  if (req.method === "OPTIONS") {
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "method_not_allowed" });
    return true;
  }

  const ip = String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "unknown").split(",")[0].trim();
  const rl = checkRateLimit(ip);
  if (!rl.ok) {
    res.setHeader("Retry-After", String(rl.retryAfter));
    sendJson(res, 429, { ok: false, error: "rate_limited", message: "Too many map generations. Please wait a few seconds." });
    return true;
  }

  let body;
  try {
    const raw = await readBody(req, 8192);
    body = JSON.parse(raw || "{}");
  } catch (e) {
    sendJson(res, 400, { ok: false, error: "invalid_json" });
    return true;
  }

  const prompt = sanitizeStr(body.prompt || "", 400);
  const title = sanitizeStr(body.title || "", 60);
  if (!prompt || prompt.length < 2) {
    sendJson(res, 400, { ok: false, error: "prompt_required", message: "Please enter a map prompt." });
    return true;
  }

  const filterPrompt = checkContentFilter(prompt);
  if (!filterPrompt.ok) {
    sendJson(res, 400, { ok: false, error: "content_blocked", category: filterPrompt.category, message: filterPrompt.reason });
    return true;
  }
  if (title) {
    const filterTitle = checkContentFilter(title);
    if (!filterTitle.ok) {
      sendJson(res, 400, { ok: false, error: "content_blocked", category: filterTitle.category, message: filterTitle.reason });
      return true;
    }
  }

  try {
    const { plan, model } = await callLlmForMap(prompt, title);
    sendJson(res, 200, { ok: true, source: "ai", model, plan });
  } catch (e) {
    console.error("[mapgen] LLM error:", e.message);
    sendJson(res, 502, { ok: false, error: "ai_unavailable", message: "AI generator temporarily unavailable; use offline fallback." });
  }
  return true;
}

module.exports = { handleMapGenRequest, callLlmForMap, normalizePlan };
