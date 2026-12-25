import { spawn } from "node:child_process";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { readKvValue, writeKvValue } from "./lib/kv.js";
import { fetchVvhan } from "../src/api/vvhan.js";
import { regions } from "../src/api/gemini.js";
import { withPreferredPort } from "../src/api/node-filter.js";

// Never follow redirects with credentials. curl receives the API key on stdin.
function request(port, url, key) {
  return new Promise(resolve => {
    const child = spawn("curl", ["-q", "-s", "--max-time", "9", "--max-filesize", "4000000",
      "--noproxy", "", "--proxy", "socks5h://127.0.0.1:" + port, "-w", "\n%{http_code}",
      ...(key ? ["-H", "@-"] : []), url], { env: { PATH: process.env.PATH } });
    let body = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { body += chunk; });
    child.stdin.on("error", () => {});
    child.stdin.end(key ? "x-goog-api-key: " + key + "\n" : "");
    child.on("error", () => resolve(""));
    child.on("close", code => resolve(code ? "" : body));
  });
}

export async function probe(get, key) {
  const trace = await get("https://www.cloudflare.com/cdn-cgi/trace");
  const country = trace.endsWith("\n200") && trace.match(/^loc=([A-Z]{2})$/m)?.[1];
  if (!country || country === "XX") return null;
  if (!regions.has(country)) return { country };
  const page = await get("https://gemini.google.com/app?hl=en");
  const models = await get("https://generativelanguage.googleapis.com/v1beta/models", key);
  const restricted = /not (?:yet )?(?:available|supported) in your (?:country|region)|user location is not supported|isn't currently supported in your country/i.test(page + models);
  const web = !restricted && page.endsWith("\n200") && /<chat-app\b/i.test(page)
    && page.includes("BardChatUi") && !/unusual traffic|<title>Sign in|<title>[^<]*captcha/i.test(page);
  let api = false;
  try {
    api = !restricted && models.endsWith("\n200") && JSON.parse(models.slice(0, -4)).models
      .some(model => model.name.startsWith("models/gemini-") && model.supportedGenerationMethods.includes("generateContent"));
  } catch { /* not a model list */ }
  return { country, web, api, restricted };
}

function config(nodes, uri) {
  const url = new URL(uri);
  const q = url.searchParams;
  const host = q.get("host") || q.get("sni");
  if (url.protocol !== "vless:" || !host || q.get("type") !== "ws" || q.get("security") !== "tls"
    || !/^[a-f0-9-]{36}$/i.test(url.username)) throw new Error("Expected VLESS WS TLS");
  return {
    log: { loglevel: "none" },
    inbounds: nodes.map((_, i) => ({ listen: "127.0.0.1", port: 21000 + i, protocol: "socks", tag: "in" + i })),
    outbounds: nodes.map(({ address, port }, i) => ({
      tag: "out" + i, protocol: "vless",
      settings: { vnext: [{ address, port, users: [{ id: url.username, encryption: "none" }] }] },
      streamSettings: { network: "ws", security: "tls", tlsSettings: { serverName: q.get("sni") || host },
        wsSettings: { host, path: q.get("path") || "/" } },
    })),
    routing: { rules: nodes.map((_, i) => ({ type: "field", inboundTag: ["in" + i], outboundTag: "out" + i })) },
  };
}

async function main(env) {
  if (process.argv.includes("--smoke")) {
    const settings = config([{ address: "192.0.2.1", port: 443 }], "vless://00000000-0000-4000-8000-000000000000@example.org:443?security=tls&type=ws&host=example.org");
    const child = spawn("./xray", ["run", "-test", "-c", "stdin:"], { stdio: ["pipe", "inherit", "inherit"] });
    child.stdin.end(JSON.stringify(settings));
    child.on("exit", code => { process.exitCode = code ?? 1; });
    return;
  }
  const kv = { apiToken: env.CLOUDFLARE_API_TOKEN, accountId: env.CLOUDFLARE_ACCOUNT_ID, namespaceId: env.CLOUDFLARE_NAMESPACE_ID };
  const read = key => readKvValue({ ...kv, key });
  const [best, verified, txt] = await Promise.all([read("BEST_IPS"), read("CN_VERIFIED"), fetchVvhan()]);
  const snapshot = JSON.parse(verified || "{}");
  const feed = (txt || await read("VVHAN_LAST") || "").split("\n").map(line => ({ address: line.split(":")[0], port: 443 }));
  const candidates = [...feed, ...["all", "CT", "CU", "CM"].flatMap(k => snapshot[k] || []), ...JSON.parse(best || "[]")];
  const unique = new Map();
  for (const item of candidates) {
    const { address, port = 443 } = withPreferredPort(item);
    if (isIP(address) && [443, 2053, 2083, 2087, 2096, 8443].includes(port)) unique.set(address + ":" + port, { address, port });
  }
  const nodes = [...unique.values()].slice(0, 120);
  if (!nodes.length) throw new Error("No candidates");
  const settings = config(nodes, env.EDGETUNNEL_VLESS);
  const core = spawn("./xray", ["run", "-c", "stdin:"], { stdio: ["pipe", "ignore", "ignore"], env: { PATH: env.PATH } });
  core.stdin.on("error", () => {});
  core.stdin.end(JSON.stringify(settings));
  const results = {};
  try {
    await delay(1500);
    if (core.exitCode !== null) throw new Error("Xray startup failed");
    let next = 0;
    async function worker() {
      while (next < nodes.length) {
        const i = next++;
        const node = nodes[i];
        const result = await probe((url, key) => request(21000 + i, url, key), env.GEMINI_API_KEY);
        if (result) results[node.address + ":" + node.port] = result;
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
  } finally {
    core.kill();
  }
  const rows = Object.values(results);
  if (!rows.length) throw new Error("No exit located, previous snapshot retained");
  await writeKvValue({ ...kv, key: "GEMINI_CHECKS", value: { at: Date.now(), results } });
  console.log("Candidates", nodes.length, "located", rows.length, "web + API", rows.filter(r => r.web && r.api).length);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env).catch(() => { console.error("Gemini check failed. Check VLESS WS/TLS settings, connectivity and KV."); process.exitCode = 1; });
}
