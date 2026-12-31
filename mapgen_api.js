// The OASIS VR - AI Prompt-to-Map Generator Endpoint (POST /mapgen) v2 (Multi-level Obby + 70+ Catalog)
const crypto = require("crypto");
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
  // Obby interactive pieces
  "obby_start", "obby_checkpoint", "obby_finish", "kill_brick", "lava_brick",
  "moving_platform", "spinning_platform", "narrow_beam", "obby_tower", "obby_stairs", "bounce_pad",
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
  if (!b) { b = { min: [], hr: [] }; rateBuckets.set(ip, b); }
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
      if (bytes > maxBytes) { reject(new Error("body_too_large")); req.destroy(); return; }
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

function makeRng(seed) {
  let s = (seed >>> 0) || 1337;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function parseObbyCounts(prompt) {
  const p = String(prompt || "").toLowerCase();
  let levels = 1;
  let stages = 14;
  const lvlMatch = p.match(/(\d+)\s*(?:levels?|courses?|tracks?|lanes?|worlds?)/);
  if (lvlMatch) levels = Math.max(1, Math.min(6, parseInt(lvlMatch[1], 10) || 1));
  const stgMatch = p.match(/(\d+)\s*(?:stages?|obstacles?|jumps?|parts?|checkpoints?|rooms?)/);
  if (stgMatch) stages = Math.max(4, Math.min(100, parseInt(stgMatch[1], 10) || 14));
  else if (p.includes("mega") || p.includes("huge") || p.includes("long") || p.includes("giant")) stages = 30;
  else if (p.includes("short") || p.includes("tiny")) stages = 8;
  return { levels, stages };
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
  "levelCount": 1 to 6,
  "stageCount": 0 to 100,
  "vehicles": [
    { "kind": "car|racecar|truck|boat|helicopter|plane|jet|spaceship", "color": "#RRGGBB", "count": 1 }
  ],
  "objects": [
    {
      "type": "<from allowed catalog>",
      "x": -145 to 145 (meters),
      "y": -145 to 145 (meters),
      "z": 0 to 70 (meters),
      "yaw": 0 to 360 (degrees),
      "sx": 0.4 to 6.0,
      "sy": 0.4 to 6.0,
      "sz": 0.4 to 6.0,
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
Obby Pieces: obby_start, obby_checkpoint, obby_finish, kill_brick, lava_brick, moving_platform, spinning_platform, narrow_beam, obby_tower, obby_stairs, bounce_pad
Vehicles (static props): car_prop, boat_prop, plane_prop, rocket
Lights: street_light, beacon, crystal_light
Primitives: box, cylinder, sphere, cone, torus, wedge

Design rules:
1. Keep spawn center (x between -4 and 4, y between -4 and 4, z < 3) clear of solid obstacles.
2. FOR OBBY / PARKOUR / OBSTACLE COURSE PROMPTS:
   - Set gameMode="obby". Honor any numbers in the prompt for levels (e.g. "3 levels") and stages (e.g. "40 stages").
   - Separate multiple levels cleanly in space (e.g., different Y lanes spaced 16-20m apart), each with its OWN color theme/material!
   - Every level MUST have an obby_start pad, varied escalating stages (gaps, moving_platform, spinning_platform, narrow_beam, kill_brick/lava_brick hurdles, obby_stairs, obby_tower, bounce_pad), obby_checkpoint pads, and an obby_finish pad at the end.
   - Keep jump gaps playable in VR (3.0 to 5.5m horizontal, 0.5 to 2.2m vertical step).
3. For non-obby prompts, generate 16 to 38 well-composed themed objects plus drivable vehicles when appropriate.
4. Keep content family-friendly.`;

function extractJsonObject(rawText) {
  if (typeof rawText !== "string") return null;
  const trimmed = rawText.trim();
  try { return JSON.parse(trimmed); } catch {}
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch {}
  }
  return null;
}

function normalizePlan(raw, fallbackTitle, extraMeta = {}) {
  if (!raw || typeof raw !== "object") return null;

  const titleRaw = sanitizeStr(raw.title || fallbackTitle || "AI World", 40);
  const titleFilter = checkContentFilter(titleRaw);
  const title = titleFilter.ok && titleRaw ? titleRaw : "AI World";

  const biome = ALLOWED_BIOMES.has(String(raw.biome || "").toLowerCase()) ? String(raw.biome).toLowerCase() : "grass";
  const terrain = ALLOWED_TERRAINS.has(String(raw.terrain || "").toLowerCase()) ? String(raw.terrain).toLowerCase() : "hills";
  const water = ALLOWED_WATERS.has(String(raw.water || "").toLowerCase()) ? String(raw.water).toLowerCase() : "none";
  const timeOfDay = ALLOWED_TIMES.has(String(raw.timeOfDay || "").toLowerCase()) ? String(raw.timeOfDay).toLowerCase() : "day";
  const weather = ALLOWED_WEATHERS.has(String(raw.weather || "").toLowerCase()) ? String(raw.weather).toLowerCase() : "clear";
  const gameMode = ALLOWED_MODES.has(String(raw.gameMode || "").toLowerCase()) ? String(raw.gameMode).toLowerCase() : "explore";
  const treeDensity = clampNum(raw.treeDensity, 0, 1, 0.35);

  const vehicles = [];
  if (Array.isArray(raw.vehicles)) {
    for (const v of raw.vehicles.slice(0, 4)) {
      if (!v || typeof v !== "object") continue;
      const kind = String(v.kind || "").toLowerCase();
      if (!ALLOWED_VEHICLES.has(kind)) continue;
      vehicles.push({ kind, color: sanitizeHexColor(v.color, "#E02420"), count: Math.round(clampNum(v.count, 1, 3, 1)) });
    }
  }

  const objects = [];
  const maxObjs = gameMode === "obby" ? 240 : 60;
  if (Array.isArray(raw.objects)) {
    for (const o of raw.objects.slice(0, maxObjs)) {
      if (!o || typeof o !== "object") continue;
      let type = String(o.type || "").toLowerCase().trim().replace(/\s+/g, "_");
      if (!ALLOWED_TYPES.has(type)) {
        if (type.includes("checkpoint")) type = "obby_checkpoint";
        else if (type.includes("finish") || type.includes("goal")) type = "obby_finish";
        else if (type.includes("start")) type = "obby_start";
        else if (type.includes("kill") || type.includes("lava") || type.includes("hazard")) type = "kill_brick";
        else if (type.includes("spin") || type.includes("rotat")) type = "spinning_platform";
        else if (type.includes("mov")) type = "moving_platform";
        else if (type.includes("beam") || type.includes("tightrope")) type = "narrow_beam";
        else if (type.includes("bounce") || type.includes("trampoline")) type = "bounce_pad";
        else if (type.includes("stair")) type = "obby_stairs";
        else if (type.includes("tree") || type.includes("pine")) type = "tree_pine";
        else if (type.includes("palm")) type = "tree_palm";
        else if (type.includes("house") || type.includes("cottage") || type.includes("hut")) type = "house";
        else if (type.includes("tower") || type.includes("spire")) type = "tower";
        else if (type.includes("building") || type.includes("office")) type = "skyscraper";
        else if (type.includes("water") || type.includes("lake") || type.includes("oasis")) type = "pond";
        else if (type.includes("light") || type.includes("lamp")) type = "lamp_post";
        else if (type.includes("car") || type.includes("vehicle")) type = "car_prop";
        else if (type.includes("ship") || type.includes("boat")) type = "boat_prop";
        else if (type.includes("rock") || type.includes("stone") || type.includes("cliff")) type = "boulder";
        else type = "platform";
      }
      let x = clampNum(o.x, -150, 150, 10);
      let y = clampNum(o.y, -150, 150, 0);
      const z = clampNum(o.z, -5, 75, 0);
      if (gameMode !== "obby" && Math.hypot(x, y) < 4.2 && z < 3.0) {
        const ang = Math.atan2(y || 0.1, x || 1);
        x = Math.cos(ang) * 6.0;
        y = Math.sin(ang) * 6.0;
      }
      const mat = ALLOWED_MATERIALS.has(String(o.material || "").toLowerCase()) ? String(o.material).toLowerCase() : "stone";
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
  const plan = { title, biome, terrain, water, timeOfDay, weather, gameMode, treeDensity, vehicles, objects };
  if (extraMeta.levelCount || raw.levelCount) plan.levelCount = Math.round(clampNum(extraMeta.levelCount || raw.levelCount, 1, 6, 1));
  if (extraMeta.stageCount || raw.stageCount) plan.stageCount = Math.round(clampNum(extraMeta.stageCount || raw.stageCount, 1, 100, objects.length));
  if (extraMeta.seed) plan.seed = extraMeta.seed;
  return plan;
}

const OBBY_THEMES = [
  { name: "Neon Cyber", primary: "#00E5FF", accent: "#FF2BD6", hazard: "#FF1E42", mat: "scifi", finish: "#00FFAA" },
  { name: "Lava Foundry", primary: "#F97316", accent: "#FACC15", hazard: "#FF2200", mat: "stone", finish: "#FDE047" },
  { name: "Ice Glacier", primary: "#38BDF8", accent: "#E0F2FE", hazard: "#EF4444", mat: "snow", finish: "#7DD3FC" },
  { name: "Emerald Jungle", primary: "#22C55E", accent: "#A3E635", hazard: "#DC2626", mat: "wood", finish: "#4ADE80" },
  { name: "Gold Temple", primary: "#EAB308", accent: "#FDE68A", hazard: "#B91C1C", mat: "gold", finish: "#FEF08A" },
  { name: "Candy Sky", primary: "#EC4899", accent: "#A855F7", hazard: "#FF0055", mat: "marble", finish: "#F472B6" }
];

function buildObbyComposerPlan(prompt, optionalTitle, seed) {
  const p = String(prompt || "").toLowerCase();
  const has = (...words) => words.some((w) => p.includes(w));
  const { levels, stages } = parseObbyCounts(prompt);
  const rng = makeRng(seed);

  let biome = "space", terrain = "flat", water = "none", timeOfDay = "day", weather = "clear";
  if (has("lava", "volcano", "hell", "fire")) { biome = "lava"; water = "lava_sea"; timeOfDay = "sunset"; }
  else if (has("snow", "ice", "winter", "arctic")) { biome = "snow"; weather = "snow"; }
  else if (has("desert", "sand", "egypt")) { biome = "desert"; }
  else if (has("island", "ocean", "beach", "water")) { biome = "island"; water = "ocean"; }
  else if (has("city", "cyber", "neon")) { biome = "city"; timeOfDay = "night"; }
  else if (has("forest", "jungle")) { biome = "forest"; }
  if (has("night", "dark", "neon", "space")) timeOfDay = "night";
  else if (has("sunset")) timeOfDay = "sunset";

  const isHard = has("hard", "insane", "extreme", "impossible", "mega", "pro");
  const isEasy = has("easy", "chill", "beginner");
  const diffScale = isHard ? 1.25 : (isEasy ? 0.85 : 1.0);

  // Distribute stages evenly across levels while staying within the 240-object budget
  const stagesPerLevel = Math.max(4, Math.ceil(stages / levels));
  const objects = [];
  const add = (type, x, y, z, yaw, sx, sy, sz, color, material) => {
    objects.push({ type, x, y, z, yaw, sx, sy, sz, color, material, count: 1 });
  };

  // Pick unique starting theme offset from seed so every obby looks fresh
  const themeOffset = Math.floor(rng() * OBBY_THEMES.length);
  const laneSpacingY = 18.0;

  // Obstacle variety pool
  const stageKinds = [
    "jump_gap", "moving", "spinning", "kill_hurdle", "narrow_beam",
    "stairs", "tower", "bounce", "lava_zigzag", "double_jump"
  ];

  // Decide checkpoint cadence so every stage gets a checkpoint when budget allows, otherwise every 2 stages
  const estObjsPerStage = 2.3;
  const checkpointEvery = (levels * stagesPerLevel * estObjsPerStage + levels * 2 <= 235) ? 1 : 2;

  for (let lvl = 0; lvl < levels; lvl++) {
    const theme = OBBY_THEMES[(themeOffset + lvl) % OBBY_THEMES.length];
    const baseY = (lvl - (levels - 1) / 2) * laneSpacingY;
    let curX = 6.0;
    let curY = baseY;
    let curZ = 0.2;

    // Level Start Pad
    add("obby_start", curX, curY, curZ, 0, 1.4, 1.4, 1.0, theme.primary, theme.mat);
    curX += 4.5;

    for (let st = 0; st < stagesPerLevel; st++) {
      if (objects.length >= 235) break;
      const progress = st / Math.max(1, stagesPerLevel - 1);
      const gap = (3.1 + progress * 1.6) * diffScale + rng() * 0.5;
      const kind = stageKinds[Math.floor(rng() * stageKinds.length)];
      const lateral = (rng() - 0.5) * (2.6 + progress * 2.2);
      const col = (st % 2 === 0) ? theme.primary : theme.accent;

      if (kind === "moving") {
        add("moving_platform", curX, curY + lateral * 0.5, curZ, 0, 1.15, 1.15, 1.0, col, theme.mat);
        curX += gap + 1.0;
      } else if (kind === "spinning") {
        add("spinning_platform", curX, curY, curZ, Math.round(rng() * 180), 1.35, 1.35, 1.0, col, theme.mat);
        curX += gap + 1.3;
      } else if (kind === "kill_hurdle" || kind === "lava_zigzag") {
        add("platform", curX, curY, curZ, 0, 1.4, 1.2, 1.0, col, theme.mat);
        if (objects.length < 234) {
          add(kind === "lava_zigzag" ? "lava_brick" : "kill_brick", curX, curY, curZ + 0.45, 0, 0.35, 1.25, 0.45, theme.hazard, "lava");
        }
        curX += gap + 0.9;
      } else if (kind === "narrow_beam") {
        add("narrow_beam", curX + 1.2, curY, curZ, 0, 1.5, 0.65, 0.9, col, theme.mat);
        curX += gap + 2.4;
      } else if (kind === "stairs") {
        add("obby_stairs", curX, curY, curZ, 0, 1.1, 1.1, 1.1, col, theme.mat);
        curX += gap + 1.8;
        curZ = Math.min(55, curZ + 1.6);
      } else if (kind === "tower") {
        add("obby_tower", curX, curY, curZ, Math.round(rng() * 90), 1.1, 1.1, 1.15, col, theme.mat);
        curX += gap + 2.0;
        curZ = Math.min(55, curZ + 2.0);
      } else if (kind === "bounce") {
        add("bounce_pad", curX, curY, curZ, 0, 1.1, 1.1, 1.0, "#22FF88", "neon");
        curX += gap + 1.5;
        curZ = Math.min(55, curZ + 2.2);
      } else {
        // Classic elevated jump platform
        const stepZ = (rng() > 0.35) ? (0.4 + rng() * 0.8) : -0.3;
        curZ = Math.max(0.2, Math.min(55, curZ + stepZ));
        add("platform", curX, curY + lateral * 0.6, curZ, Math.round(rng() * 45), 1.05 - progress * 0.2, 1.05 - progress * 0.2, 1.0, col, theme.mat);
        curX += gap;
      }

      // Checkpoint pad
      if ((st + 1) % checkpointEvery === 0 && st < stagesPerLevel - 1 && objects.length < 234) {
        add("obby_checkpoint", curX, curY, curZ, 0, 1.1, 1.1, 1.0, theme.accent, "neon");
        curX += 3.6;
      }
    }

    // Level Finish Pad
    add("obby_finish", curX + 1.0, curY, curZ, 0, 1.5, 1.5, 1.2, theme.finish, "gold");
  }

  const cleanTitle = optionalTitle || sanitizeStr(`${levels}L ${stages}S Obby`, 36);
  return normalizePlan(
    { title: cleanTitle, biome, terrain, water, timeOfDay, weather, gameMode: "obby", treeDensity: 0.0, vehicles: [], objects },
    cleanTitle,
    { levelCount: levels, stageCount: stages, seed }
  );
}

function buildSmartComposerPlan(prompt, optionalTitle) {
  const p = String(prompt || "").toLowerCase();
  const has = (...words) => words.some((w) => p.includes(w));
  const seed = (Date.now() ^ crypto.randomInt(1, 0x7fffffff)) >>> 0;

  if (has("obby", "parkour", "obstacle", "stage", "stages", "checkpoint", "kill brick", "killbrick")) {
    return buildObbyComposerPlan(prompt, optionalTitle, seed);
  }

  let biome = "grass", terrain = "hills", water = "none", timeOfDay = "day", weather = "clear", gameMode = "explore", treeDensity = 0.35;
  if (has("space", "moon", "mars", "planet", "galaxy", "alien", "sci-fi", "scifi", "station", "astronaut")) { biome = "space"; terrain = "flat"; timeOfDay = "night"; treeDensity = 0.0; }
  else if (has("desert", "egypt", "pyramid", "sphinx", "sahara", "dune", "cactus", "western", "cowboy")) { biome = "desert"; terrain = "hills"; treeDensity = 0.05; }
  else if (has("snow", "ice", "arctic", "winter", "glacier", "igloo", "santa", "christmas", "blizzard")) { biome = "snow"; terrain = "mountains"; weather = "snow"; treeDensity = 0.35; }
  else if (has("lava", "volcano", "hell", "magma", "inferno", "fire", "nether")) { biome = "lava"; terrain = "mountains"; water = "lava_sea"; timeOfDay = "sunset"; treeDensity = 0.0; }
  else if (has("island", "beach", "tropical", "pirate", "ocean", "resort", "hawaii", "palm")) { biome = "island"; terrain = "hills"; water = "ocean"; treeDensity = 0.45; }
  else if (has("city", "cyberpunk", "downtown", "tokyo", "new york", "neon", "street", "urban", "airport")) { biome = "city"; terrain = "flat"; treeDensity = 0.1; }
  else if (has("forest", "woods", "jungle", "camp", "cabin", "nature", "pine")) { biome = "forest"; terrain = "hills"; treeDensity = 0.75; }

  if (has("night", "midnight", "dark", "cyberpunk", "neon", "spooky", "haunted")) timeOfDay = "night";
  else if (has("sunset", "dusk", "evening", "golden")) timeOfDay = "sunset";
  if (has("rain", "storm", "wet")) weather = "rain";
  else if (has("fog", "mist", "spooky", "haunted")) weather = "fog";
  if (has("lake", "pond", "oasis")) water = "lake";
  else if (has("river", "waterfall")) water = "river";
  if (has("race", "track", "speed", "racing", "drift")) gameMode = "race";
  else if (has("pvp", "battle", "arena", "war", "fight", "shoot")) gameMode = "pvp";

  const vehicles = [];
  if (has("car", "city", "race", "street", "buggy", "drift", "drive")) vehicles.push({ kind: has("race", "sport", "fast") ? "racecar" : "car", color: "#E52521", count: 2 });
  if (has("truck", "farm", "monster", "desert")) vehicles.push({ kind: "truck", color: "#D97706", count: 1 });
  if (has("plane", "airport", "runway", "hangar", "fly", "jet")) vehicles.push({ kind: has("jet", "fighter") ? "jet" : "plane", color: "#E2E8F0", count: 1 });
  if (has("helicopter", "heli", "chopper")) vehicles.push({ kind: "helicopter", color: "#1D4ED8", count: 1 });
  if (has("boat", "pirate", "island", "ocean", "lake", "yacht")) vehicles.push({ kind: "boat", color: "#F8FAFC", count: 1 });
  if (has("space", "spaceship", "ufo", "rocket", "alien", "mars", "moon")) vehicles.push({ kind: "spaceship", color: "#38BDF8", count: 1 });

  const objects = [];
  const add = (type, x, y, z, yaw, sx, sy, sz, color, material, count = 1) => {
    objects.push({ type, x, y, z, yaw, sx, sy, sz, color, material, count });
  };

  if (has("pyramid", "egypt", "sphinx")) {
    add("pyramid", 20, 12, 0, 0, 2.2, 2.2, 2.2, "#D4B475", "sand");
    add("pyramid", -22, 18, 0, 15, 1.5, 1.5, 1.5, "#C9A566", "sand");
    add("temple", 0, 22, 0, 180, 1.3, 1.3, 1.3, "#E0C088", "sand");
    add("pond", 12, -12, 0, 0, 1.4, 1.4, 1.0, "#1E90FF", "water");
    add("tree_palm", 16, -15, 0, 0, 1.1, 1.1, 1.2, "#2E8B57", "grass", 4);
    add("pillar", -8, 12, 0, 0, 1.0, 1.0, 1.2, "#D8BC84", "sand", 4);
    add("statue", 0, 12, 0, 180, 1.5, 1.5, 1.5, "#D4AF37", "gold");
    add("torch", 6, 10, 0, 0, 1.0, 1.0, 1.0, "#FF7A18", "neon", 4);
  } else if (has("cyberpunk", "neon", "futuristic", "city", "downtown", "tokyo")) {
    add("skyscraper", 18, 16, 0, 0, 1.3, 1.3, 1.8, "#1E293B", "glass", 3);
    add("skyscraper", -18, 16, 0, 90, 1.2, 1.2, 1.5, "#0F172A", "concrete", 3);
    add("tower", 0, 28, 0, 0, 1.4, 1.4, 2.0, "#334155", "metal");
    add("neon_ring", 0, 14, 2, 0, 1.6, 1.6, 1.6, "#00F5FF", "neon");
    add("neon_ring", 0, 22, 4, 0, 1.8, 1.8, 1.8, "#FF2BD6", "neon");
    add("street_light", 9, -8, 0, 0, 1.0, 1.0, 1.0, "#38BDF8", "neon", 5);
    add("car_prop", -10, -10, 0, 35, 1.0, 1.0, 1.0, "#EC4899", "metal", 3);
    add("shop", 14, -14, 0, 270, 1.1, 1.1, 1.1, "#475569", "scifi", 2);
    add("portal_ring", -14, -16, 0, 45, 1.3, 1.3, 1.3, "#A855F7", "neon");
  } else if (has("space", "moon", "mars", "station", "rocket", "alien")) {
    add("dome", 16, 14, 0, 0, 1.5, 1.5, 1.4, "#94A3B8", "scifi", 2);
    add("rocket", -16, 16, 0, 0, 1.5, 1.5, 1.6, "#F8FAFC", "metal");
    add("spaceship_pad", -16, 16, 0, 0, 1.6, 1.6, 1.0, "#38BDF8", "scifi");
    add("spaceship_pad", 14, -14, 0, 0, 1.4, 1.4, 1.0, "#22D3EE", "scifi");
    add("crystal_light", -12, -14, 0, 0, 1.3, 1.3, 1.6, "#C084FC", "neon", 5);
    add("portal_ring", 0, 22, 1, 0, 1.8, 1.8, 1.8, "#22D3EE", "neon");
    add("boulder", 24, -6, 0, 0, 1.5, 1.5, 1.2, "#64748B", "stone", 5);
    add("beacon", 10, 8, 0, 0, 1.0, 1.0, 1.2, "#38BDF8", "neon", 4);
  } else if (has("castle", "medieval", "kingdom", "knight", "dragon", "fantasy")) {
    add("castle", 0, 22, 0, 180, 1.6, 1.6, 1.6, "#9CA3AF", "stone");
    add("house", -18, 6, 0, 45, 1.0, 1.0, 1.0, "#D6C3A5", "wood", 4);
    add("windmill", 20, -10, 0, 210, 1.2, 1.2, 1.2, "#E5D3B3", "wood");
    add("fountain", 0, 9, 0, 0, 1.1, 1.1, 1.1, "#CBD5E1", "marble");
    add("bridge", 16, 12, 0, 30, 1.2, 1.2, 1.2, "#8B7355", "stone");
    add("torch", -6, 14, 0, 0, 1.0, 1.0, 1.0, "#F97316", "neon", 4);
    add("tree_oak", -22, -14, 0, 0, 1.2, 1.2, 1.2, "#2E7D32", "grass", 5);
  } else {
    add("house", 14, 12, 0, 210, 1.1, 1.1, 1.1, "#E2D1B3", "wood", 3);
    add("tower", -16, 16, 0, 0, 1.2, 1.2, 1.3, "#94A3B8", "stone");
    add("fountain", 0, 11, 0, 0, 1.1, 1.1, 1.1, "#E2E8F0", "marble");
    add("tree_oak", -18, -10, 0, 0, 1.2, 1.2, 1.2, "#2D6A4F", "grass", 5);
    add("campfire", 10, -10, 0, 0, 1.0, 1.0, 1.0, "#F97316", "neon");
    add("bench", 5, 9, 0, 120, 1.0, 1.0, 1.0, "#92400E", "wood", 3);
    add("lamp_post", -6, 9, 0, 0, 1.0, 1.0, 1.0, "#FEF08A", "neon", 4);
    add("arch", 0, 22, 0, 0, 1.3, 1.3, 1.3, "#CBD5E1", "stone");
  }

  const cleanTitle = optionalTitle || sanitizeStr(prompt.split(/[,.!?]/)[0], 36) || "AI World";
  return normalizePlan({ title: cleanTitle, biome, terrain, water, timeOfDay, weather, gameMode, treeDensity, vehicles, objects }, cleanTitle, { seed });
}

function getConfiguredProviders() {
  const providers = [];
  if (process.env.LLM_API_URL && process.env.LLM_API_KEY) {
    providers.push({ name: "custom", url: process.env.LLM_API_URL, key: process.env.LLM_API_KEY, model: process.env.LLM_MODEL || "gpt-4o-mini" });
  }
  if (process.env.OPENAI_API_KEY) {
    providers.push({ name: "openai", url: "https://api.openai.com/v1/chat/completions", key: process.env.OPENAI_API_KEY, model: process.env.LLM_MODEL || "gpt-4o-mini" });
  }
  if (process.env.XAI_API_KEY) {
    providers.push({ name: "xai", url: "https://api.x.ai/v1/chat/completions", key: process.env.XAI_API_KEY, model: process.env.LLM_MODEL || "grok-3-mini" });
  }
  if (process.env.GROQ_API_KEY) {
    providers.push({ name: "groq", url: "https://api.groq.com/openai/v1/chat/completions", key: process.env.GROQ_API_KEY, model: process.env.LLM_MODEL || "llama-3.3-70b-versatile" });
  }
  if (process.env.OPENROUTER_API_KEY) {
    providers.push({ name: "openrouter", url: "https://openrouter.ai/api/v1/chat/completions", key: process.env.OPENROUTER_API_KEY, model: process.env.LLM_MODEL || "openai/gpt-4o-mini" });
  }
  if (process.env.GITHUB_MODELS_TOKEN) {
    providers.push({ name: "github-models", url: "https://models.inference.ai.azure.com/chat/completions", key: process.env.GITHUB_MODELS_TOKEN, model: process.env.LLM_MODEL || "gpt-4o-mini" });
  }
  providers.push({ name: "pollinations", url: "https://text.pollinations.ai/openai", key: "", model: "openai" });
  return providers;
}

async function callLlmForMap(prompt, optionalTitle) {
  const seed = (Date.now() ^ crypto.randomInt(1, 0x7fffffff)) >>> 0;
  const userMsg = optionalTitle
    ? `Seed ${seed}. Map title hint: "${optionalTitle}". Build this VR world: ${prompt}`
    : `Seed ${seed}. Build this VR world: ${prompt}`;

  const providers = getConfiguredProviders();
  let lastErr = null;
  for (const prov of providers) {
    const headers = { "Content-Type": "application/json" };
    if (prov.key) headers["Authorization"] = `Bearer ${prov.key}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 11000);
    try {
      const resp = await fetch(prov.url, {
        method: "POST",
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: prov.model,
          temperature: 0.8,
          max_tokens: 3200,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: userMsg }
          ]
        })
      });
      if (!resp.ok) {
        const errTxt = await resp.text().catch(() => "");
        throw new Error(`${prov.name}_http_${resp.status}: ${errTxt.slice(0, 140)}`);
      }
      const data = await resp.json();
      const content = data?.choices?.[0]?.message?.content || "";
      const parsed = extractJsonObject(content);
      const plan = normalizePlan(parsed, optionalTitle, { seed });
      if (!plan) throw new Error(`${prov.name}_invalid_plan_json`);
      return { plan, model: data?.model || prov.model, source: "ai" };
    } catch (e) {
      lastErr = e;
      console.error("[mapgen] provider failed:", prov.name, e.message);
    } finally {
      clearTimeout(timer);
    }
  }
  const fallbackPlan = buildSmartComposerPlan(prompt, optionalTitle);
  if (fallbackPlan) {
    return { plan: fallbackPlan, model: "oasis-smart-composer-v2", source: "smart_composer", llmWarning: lastErr?.message || "" };
  }
  throw lastErr || new Error("ai_unavailable");
}

async function handleMapGenRequest(req, res) {
  const urlObj = new URL(req.url, "http://localhost");
  const path = urlObj.pathname;
  if (path !== "/mapgen" && path !== "/api/mapgen") return false;

  if (req.method === "OPTIONS") { sendJson(res, 200, { ok: true }); return true; }
  if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "method_not_allowed" }); return true; }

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
  } catch {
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
    const { plan, model, source } = await callLlmForMap(prompt, title);
    sendJson(res, 200, { ok: true, source: source || "ai", model, plan });
  } catch (e) {
    console.error("[mapgen] LLM error:", e.message);
    sendJson(res, 502, { ok: false, error: "ai_unavailable", message: "AI generator temporarily unavailable; use offline fallback." });
  }
  return true;
}

module.exports = { handleMapGenRequest, callLlmForMap, normalizePlan, buildSmartComposerPlan, buildObbyComposerPlan };
