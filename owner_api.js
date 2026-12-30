// The OASIS VR - One-Time Permanent Owner Claim API (Turso-backed)
const crypto = require("crypto");

function getTursoUrl() {
  return (process.env.TURSO_DB_URL || "").replace(/^libsql:\/\//, "https://").replace(/\/$/, "");
}

function getTursoToken() {
  return process.env.TURSO_AUTH_TOKEN || "";
}

function getPasscodePlain() {
  return (process.env.OASIS_OWNER_PASSCODE || "").trim();
}

function getPasscodeSalt() {
  return (process.env.OASIS_OWNER_PASSCODE_SALT || "").trim();
}

function getPasscodeHash() {
  return (process.env.OASIS_OWNER_PASSCODE_HASH || "").trim();
}

function isPasscodeConfigured() {
  return Boolean(getPasscodePlain() || (getPasscodeSalt() && getPasscodeHash()));
}

function getTokenSecret() {
  return process.env.OASIS_OWNER_TOKEN_SECRET || "";
}

function getAdminResetSecret() {
  return process.env.OASIS_ADMIN_RESET_SECRET || "";
}

// Constant-time string comparison via HMAC-SHA256 so neither value nor length leaks.
const COMPARE_KEY = crypto.randomBytes(32);
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ha = crypto.createHmac("sha256", COMPARE_KEY).update(a, "utf8").digest();
  const hb = crypto.createHmac("sha256", COMPARE_KEY).update(b, "utf8").digest();
  return crypto.timingSafeEqual(ha, hb);
}

function verifyPasscode(candidate) {
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  const plain = getPasscodePlain();
  if (plain) {
    return constantTimeEqual(trimmed, plain);
  }
  const salt = getPasscodeSalt();
  const expectedHex = getPasscodeHash();
  if (salt && expectedHex) {
    const derivedHex = crypto.scryptSync(trimmed, salt, 32).toString("hex");
    return constantTimeEqual(derivedHex, expectedHex);
  }
  return false;
}

function sanitizeId(v, maxLen = 128) {
  if (typeof v !== "string" && typeof v !== "number") return "";
  return String(v).replace(/[\r\n\t]/g, "").trim().slice(0, maxLen);
}

function sanitizeNumericMetaId(v) {
  const s = sanitizeId(v, 64);
  if (!s) return "";
  return /^[0-9]{4,32}$/.test(s) ? s : "";
}

// Rate limiting: lock out after MAX_WRONG_ATTEMPTS wrong attempts within WINDOW_MS
const RATE_LIMIT_MAX_WRONG = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const rateBuckets = new Map(); // key -> { count, resetAt }

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  if (typeof xff === "string" && xff.trim()) {
    return xff.split(",")[0].trim().slice(0, 64);
  }
  return (req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "unknown").slice(0, 64);
}

function checkRateLimit(keys) {
  const now = Date.now();
  let maxRetrySec = 0;
  for (const key of keys) {
    if (!key) continue;
    const b = rateBuckets.get(key);
    if (!b) continue;
    if (now >= b.resetAt) {
      rateBuckets.delete(key);
      continue;
    }
    if (b.count >= RATE_LIMIT_MAX_WRONG) {
      const retrySec = Math.max(1, Math.ceil((b.resetAt - now) / 1000));
      if (retrySec > maxRetrySec) maxRetrySec = retrySec;
    }
  }
  return maxRetrySec;
}

function recordWrongAttempt(keys) {
  const now = Date.now();
  for (const key of keys) {
    if (!key) continue;
    const b = rateBuckets.get(key);
    if (!b || now >= b.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    } else {
      b.count += 1;
    }
  }
}

function clearRateLimits() {
  rateBuckets.clear();
}

function signOwnerToken(payloadObj) {
  const secret = getTokenSecret();
  if (!secret) throw new Error("token_secret_not_configured");
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update("v1." + payloadB64).digest("base64url");
  return "v1." + payloadB64 + "." + sig;
}

async function tursoExec(sql, args = []) {
  const url = getTursoUrl();
  const token = getTursoToken();
  if (!url || !token) {
    throw new Error("turso_not_configured");
  }
  const res = await fetch(`${url}/v2/pipeline`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      requests: [
        {
          type: "execute",
          stmt: {
            sql,
            args: args.map((v) => ({
              type: typeof v === "number" ? "integer" : "text",
              value: String(v)
            }))
          }
        },
        { type: "close" }
      ]
    })
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => "");
    throw new Error(`turso_http_${res.status}: ${txt.slice(0, 120)}`);
  }
  const json = await res.json();
  const first = json && json.results && json.results[0];
  if (!first || first.type !== "ok") {
    const msg = (first && first.error && first.error.message) ? first.error.message : "turso_exec_error";
    const err = new Error(msg);
    err.tursoCode = first && first.error && first.error.code;
    throw err;
  }
  return first.response.result;
}

let schemaReady = false;
async function ensureOwnerSchema() {
  if (schemaReady) return;
  await tursoExec(`CREATE TABLE IF NOT EXISTS oasis_owner_claim (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    meta_user_id TEXT NOT NULL DEFAULT '',
    device_id TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    claimed_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  schemaReady = true;
}

async function initOwnerStore() {
  try {
    await ensureOwnerSchema();
    console.log("[owner_api] Turso oasis_owner_claim schema ready");
  } catch (e) {
    console.error("[owner_api] Turso schema init deferred:", e.message);
  }
}

async function getClaimRow() {
  await ensureOwnerSchema();
  const result = await tursoExec(
    "SELECT meta_user_id, device_id, username, claimed_at, updated_at FROM oasis_owner_claim WHERE id = 1"
  );
  const rows = result && result.rows ? result.rows : [];
  if (rows.length === 0) return null;
  const r = rows[0];
  return {
    metaUserId: (r[0] && r[0].value) ? String(r[0].value) : "",
    deviceId: (r[1] && r[1].value) ? String(r[1].value) : "",
    username: (r[2] && r[2].value) ? String(r[2].value) : "",
    claimedAt: (r[3] && r[3].value) ? String(r[3].value) : "",
    updatedAt: (r[4] && r[4].value) ? String(r[4].value) : ""
  };
}

function identityMatchesClaim(claim, metaUserId, deviceId) {
  if (!claim) return false;
  if (claim.metaUserId) {
    if (metaUserId) return claim.metaUserId === metaUserId;
    return Boolean(deviceId && claim.deviceId && claim.deviceId === deviceId);
  }
  return Boolean(deviceId && claim.deviceId && claim.deviceId === deviceId);
}

function readJsonBody(req, maxBytes = 16384) {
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
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization"
  });
  res.end(JSON.stringify(obj));
}

async function handleOwnerRequest(req, res) {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  if (!path.startsWith("/api/owner")) return false;

  if (req.method === "OPTIONS") {
    send(res, 204, {});
    return true;
  }

  // GET /api/owner/status?metaUserId=...&deviceId=...
  if (req.method === "GET" && (path === "/api/owner/status" || path === "/api/owner/status/")) {
    try {
      const metaUserId = sanitizeNumericMetaId(url.searchParams.get("metaUserId") || "");
      const deviceId = sanitizeId(url.searchParams.get("deviceId") || "", 128);
      const claim = await getClaimRow();
      if (!claim) {
        send(res, 200, { ok: true, claimed: false, owner: false });
        return true;
      }
      const isOwner = identityMatchesClaim(claim, metaUserId, deviceId);
      let effectiveMetaId = claim.metaUserId;
      // Attach Meta ID later if the claim was originally made with deviceId only
      if (isOwner && !claim.metaUserId && metaUserId) {
        const nowIso = new Date().toISOString();
        await tursoExec(
          "UPDATE oasis_owner_claim SET meta_user_id = ?, updated_at = ? WHERE id = 1 AND meta_user_id = ''",
          [metaUserId, nowIso]
        );
        effectiveMetaId = metaUserId;
      }
      if (!isOwner) {
        send(res, 200, { ok: true, claimed: true, owner: false });
        return true;
      }
      const token = signOwnerToken({
        role: "owner",
        metaUserId: effectiveMetaId,
        deviceId: claim.deviceId,
        claimedAt: claim.claimedAt
      });
      send(res, 200, {
        ok: true,
        claimed: true,
        owner: true,
        token,
        metaUserId: effectiveMetaId,
        deviceId: claim.deviceId,
        claimedAt: claim.claimedAt
      });
      return true;
    } catch (e) {
      console.error("[owner_api] /status error:", e.message);
      send(res, 503, { ok: false, error: "storage_unavailable" });
      return true;
    }
  }

  // POST /api/owner/claim
  if (req.method === "POST" && (path === "/api/owner/claim" || path === "/api/owner/claim/")) {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      send(res, 400, { ok: false, error: e.message || "invalid_json" });
      return true;
    }

    if (!isPasscodeConfigured() || !getTokenSecret()) {
      send(res, 503, { ok: false, error: "owner_claim_not_configured" });
      return true;
    }

    const code = typeof body.code === "string" ? body.code.trim() : "";
    const metaUserId = sanitizeNumericMetaId(body.metaUserId || "");
    const deviceId = sanitizeId(body.deviceId || "", 128);
    const username = sanitizeId(body.username || "", 64);

    if (!deviceId && !metaUserId) {
      send(res, 400, { ok: false, error: "identity_required" });
      return true;
    }

    const ip = getClientIp(req);
    const rlKeys = [
      `ip:${ip}`,
      deviceId ? `dev:${deviceId}` : "",
      metaUserId ? `meta:${metaUserId}` : ""
    ].filter(Boolean);

    const retrySec = checkRateLimit(rlKeys);
    if (retrySec > 0) {
      send(res, 429, { ok: false, error: "rate_limited", retryAfterSec: retrySec });
      return true;
    }

    if (!code || !verifyPasscode(code)) {
      recordWrongAttempt(rlKeys);
      const afterRetry = checkRateLimit(rlKeys);
      if (afterRetry > 0) {
        send(res, 429, { ok: false, error: "rate_limited", retryAfterSec: afterRetry });
      } else {
        send(res, 401, { ok: false, error: "invalid_code" });
      }
      return true;
    }

    // Passcode is valid. Atomically claim in Turso (first claim wins forever).
    try {
      const existing = await getClaimRow();
      if (existing) {
        if (!identityMatchesClaim(existing, metaUserId, deviceId)) {
          send(res, 403, { ok: false, error: "already_claimed", owner: false, claimed: true });
          return true;
        }
        let effectiveMetaId = existing.metaUserId;
        if (!existing.metaUserId && metaUserId) {
          const nowIso = new Date().toISOString();
          await tursoExec(
            "UPDATE oasis_owner_claim SET meta_user_id = ?, updated_at = ? WHERE id = 1 AND meta_user_id = ''",
            [metaUserId, nowIso]
          );
          effectiveMetaId = metaUserId;
        }
        const token = signOwnerToken({
          role: "owner",
          metaUserId: effectiveMetaId,
          deviceId: existing.deviceId,
          claimedAt: existing.claimedAt
        });
        send(res, 200, {
          ok: true,
          owner: true,
          claimed: true,
          alreadyOwned: true,
          token,
          metaUserId: effectiveMetaId,
          deviceId: existing.deviceId,
          claimedAt: existing.claimedAt
        });
        return true;
      }

      const nowIso = new Date().toISOString();
      try {
        await tursoExec(
          "INSERT INTO oasis_owner_claim (id, meta_user_id, device_id, username, claimed_at, updated_at) VALUES (1, ?, ?, ?, ?, ?)",
          [metaUserId, deviceId, username, nowIso, nowIso]
        );
      } catch (insertErr) {
        const raced = await getClaimRow();
        if (raced && !identityMatchesClaim(raced, metaUserId, deviceId)) {
          send(res, 403, { ok: false, error: "already_claimed", owner: false, claimed: true });
          return true;
        }
        if (!raced) throw insertErr;
      }

      const token = signOwnerToken({
        role: "owner",
        metaUserId,
        deviceId,
        claimedAt: nowIso
      });
      send(res, 200, {
        ok: true,
        owner: true,
        claimed: true,
        token,
        metaUserId,
        deviceId,
        claimedAt: nowIso
      });
      return true;
    } catch (e) {
      console.error("[owner_api] /claim error:", e.message);
      send(res, 503, { ok: false, error: "storage_unavailable" });
      return true;
    }
  }

  // POST /api/owner/reset (admin recovery only)
  if (req.method === "POST" && (path === "/api/owner/reset" || path === "/api/owner/reset/")) {
    const adminSecret = getAdminResetSecret();
    if (!adminSecret) {
      send(res, 503, { ok: false, error: "admin_reset_not_configured" });
      return true;
    }
    let body = {};
    try {
      body = await readJsonBody(req);
    } catch (e) {
      send(res, 400, { ok: false, error: e.message || "invalid_json" });
      return true;
    }
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const provided = bearer || (typeof body.adminSecret === "string" ? body.adminSecret.trim() : "");
    if (!provided || !constantTimeEqual(provided, adminSecret)) {
      send(res, 401, { ok: false, error: "unauthorized" });
      return true;
    }
    try {
      await ensureOwnerSchema();
      await tursoExec("DELETE FROM oasis_owner_claim WHERE id = 1");
      clearRateLimits();
      send(res, 200, { ok: true, reset: true, claimed: false });
      return true;
    } catch (e) {
      console.error("[owner_api] /reset error:", e.message);
      send(res, 503, { ok: false, error: "storage_unavailable" });
      return true;
    }
  }

  send(res, 404, { ok: false, error: "not_found" });
  return true;
}

module.exports = { initOwnerStore, handleOwnerRequest };
