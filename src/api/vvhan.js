import { filterChecked, readSnapshot, tag } from "./gemini.js";
import { textResponse } from "../utils/response.js";

const ORIGINAL = "https://api.vvhan.com/tool/cf_ip";
const SOURCE = "https://api.4ce.cn/api/bestCFIP";
const BACKUP_KEY = "VVHAN_LAST";
const CARRIERS = ["CT", "CU", "CM"];

function formatItems(json) {
  if (json?.data?.v4) {
    const items = CARRIERS.flatMap(line => Array.isArray(json.data.v4[line])
      ? json.data.v4[line].map(item => ({ ...item, line })) : []);
    json = { success: json.success, data: { items } };
  }
  if (json.success !== true || !Array.isArray(json.data?.items)) throw new Error("Invalid vvHan response");
  const lines = [];
  const seen = new Set();
  for (const carrier of CARRIERS) {
    for (const item of json.data.items) {
      if (item?.line !== carrier) continue;
      const ip = String(item.ip || "").trim();
      const parts = ip.split(".");
      if (parts.length !== 4 || !parts.every((part) => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255) || seen.has(ip)) continue;
      seen.add(ip);
      const delay = /^\d+(?:\.\d+)?$/.test(String(item.latency)) ? Number(item.latency) : NaN;
      const suffix = Number.isFinite(delay) && delay >= 0 ? `-${Math.round(delay)}ms` : "";
      lines.push(`${ip}:443#vvHan-${carrier}${suffix}`);
    }
  }
  if (!lines.length) throw new Error("No valid vvHan IPv4 addresses");
  return lines.join("\n") + "\n";
}

function output(text, source, status = 200) {
  const response = textResponse(text);
  response.headers.set("Cache-Control", status === 200 ? "public, max-age=300" : "no-store");
  response.headers.set("X-Vvhan-Source", source);
  return new Response(response.body, { status, headers: response.headers });
}

export async function fetchVvhan(fetchImpl = fetch) {
  for (const source of [ORIGINAL, SOURCE]) {
    try {
      const response = await fetchImpl(source, {
        headers: { Accept: "application/json" }, redirect: "error",
        signal: AbortSignal.timeout(4000),
        cf: { cacheTtlByStatus: { "200-299": 300, "400-599": 30 }, cacheEverything: true },
      });
      if (response.ok) return formatItems(await response.json());
    } catch { /* try the alternate feed */ }
  }
  return null;
}

let pending;
export async function handleVvhan(env, { fetchImpl = fetch } = {}) {
  const snapshot = await readSnapshot(env.SUB_KV);
  if (snapshot?.vvhan) return checkedOutput(snapshot.vvhan, "snapshot", snapshot.results || {});
  // Share only plain data, never a Response stream, between concurrent requests.
  pending ??= refresh(env.SUB_KV, fetchImpl).finally(() => { pending = null; });
  const { text, source } = await pending;
  if (!text) return output("vvHan temporarily unavailable\n", "unavailable", 503);
  return checkedOutput(text, source, snapshot === null ? null : snapshot.results || {});
}

function checkedOutput(text, source, checks) {
  const nodes = text.trim().split("\n").map(line => ({ address: line.split(":")[0], line }));
  const allowed = filterChecked(nodes, checks);
  if (!allowed.length) return output("", "filtered", 503);
  return output(allowed.map(node => node.line + (node.gemini ? tag : "") + "\n").join(""), source);
}

async function refresh(kv, fetchImpl) {
  let backup;
  let savedAt = 0;
  try {
    if (kv?.getWithMetadata) {
      const entry = await kv.getWithMetadata(BACKUP_KEY);
      backup = entry.value;
      savedAt = entry.metadata?.at || 0;
    } else {
      backup = await kv?.get(BACKUP_KEY);
    }
  } catch { /* live feed can still work */ }
  if (backup && Date.now() - savedAt < 300000) return { text: backup, source: "cache" };
  const text = await fetchVvhan(fetchImpl);
  if (!text) return { text: backup, source: "backup" };
  if (kv && backup !== undefined && backup !== text) {
    try {
      await kv.put(BACKUP_KEY, text, { metadata: { at: Date.now() } });
    } catch { /* KV write throttling must not break a live response */ }
  }
  return { text, source: "live" };
}
