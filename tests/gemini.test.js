import test from "node:test";
import assert from "node:assert/strict";
import { probe } from "../scripts/gemini-check.js";
import { filterChecked, readChecks, regions } from "../src/api/gemini.js";
import { handleVvhan } from "../src/api/vvhan.js";
import { handleSub } from "../src/api/sub.js";

const good = { country: "JP", web: true };
const results = { "104.16.1.1:443": good, "104.16.1.2:443": { country: "IR" } };
const checks = JSON.stringify({ at: Date.now(), results });

test("only verified intersection countries, fresh results and matching ports", async () => {
  assert.equal(regions.size, 230);
  for (const code of ["IR", "CN", "HK", "MO", "RU", "SY", "KP", "XX"]) {
    assert.equal(regions.has(code), false);
  }
  const nodes = [{ address: "104.16.1.1", port: 8443 }, { address: "104.16.1.2" }];
  assert.deepEqual(filterChecked(nodes, results), []);
  assert.deepEqual(await readChecks({ get: async () => JSON.stringify({ at: 1, results }) }), {});
});

test("probe only checks exit and public web page, without an API key", async () => {
  const web = "<chat-app>BardChatUi</chat-app>\n200";
  for (const page of [web, "<title>Sign in</title>\n200", "", "unusual traffic" + web, "not available in your region" + web, web.replace("200", "429")]) {
    const urls = [];
    const result = await probe(async url => {
      urls.push(url);
      return urls.length === 1 ? "loc=JP\n\n200" : page;
    });
    assert.deepEqual(urls, ["https://www.cloudflare.com/cdn-cgi/trace", "https://gemini.google.com/app?hl=en"]);
    const nodes = filterChecked([{ address: "104.16.1.1" }], { "104.16.1.1:443": result });
    if (page.startsWith("not available")) assert.deepEqual(nodes, []);
    else assert.equal(nodes[0].gemini, page === web);
  }
  const replies = ["loc=IR\n\n200"];
  assert.deepEqual(await probe(async () => replies.shift()), { country: "IR" });
});

test("vvHan v4 single refresh, raw backup and identical filtering on outage", async () => {
  const data = new Map([["GEMINI_CHECKS", checks]]);
  let calls = 0;
  const env = { SUB_KV: { get: async k => data.get(k) ?? null, put: async (k,v) => data.set(k,v) } };
  const fetchImpl = async url => {
    calls++;
    assert.equal(url, "https://api.vvhan.com/tool/cf_ip");
    return Response.json({ success: true, data: { v4: {
      CT: [{ ip: "104.16.1.1", latency: 15 }], CU: [{ ip: "104.16.1.2" }], CM: [{ ip: "104.16.1.1" }],
    } } });
  };
  const responses = await Promise.all(Array.from({ length: 10 }, () => handleVvhan(env, { fetchImpl })));
  assert.equal(calls, 1);
  assert.match(data.get("VVHAN_LAST"), /104\.16\.1\.2/);
  responses.push(await handleVvhan(env, { fetchImpl: async () => { throw Error(); } }));
  for (const res of responses) assert.equal(await res.text(), "104.16.1.1:443#vvHan-CT-15ms [Gemini网页可达]\n");
});

test("EdgeTunnel subscription excludes blocked nodes and preserves tag", async () => {
  const data = { GEMINI_CHECKS: checks, BEST_IPS: JSON.stringify(["104.16.1.2", "104.16.1.1"].map(address => ({ address, port: 443 }))) };
  const req = new Request("https://example.org/sub?host=example.com&uuid=00000000-0000-4000-8000-000000000000&rank=off", { headers: { "User-Agent": "edgetunnel" } });
  const res = await handleSub(req, { SUB_KV: { get: async k => data[k] ?? null } });
  const body = decodeURIComponent(Buffer.from(await res.text(), "base64").toString());
  assert.match(body, /104\.16\.1\.1.*Gemini网页可达/);
  assert.doesNotMatch(body, /104\.16\.1\.2/);
});

test("vvHan keeps the tested batch when the live IPs have rotated", async () => {
  const vvhan = "104.16.1.1:443#vvHan-CT-22ms\n104.16.1.2:443#vvHan-CU-10ms\n";
  const env = { SUB_KV: { get: async () => JSON.stringify({ at: Date.now(), results, vvhan }) } };
  const response = await handleVvhan(env, { fetchImpl: async () => Response.json({ success: true,
    data: { items: [{ ip: "104.16.2.3", line: "CT" }] } }) });
  assert.equal(response.headers.get("X-Vvhan-Source"), "snapshot");
  assert.equal(await response.text(), "104.16.1.1:443#vvHan-CT-22ms [Gemini网页可达]\n");
});
