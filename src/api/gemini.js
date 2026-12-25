// Intersection of https://support.google.com/gemini/answer/13575153?hl=en
// and https://ai.google.dev/gemini-api/docs/available-regions?hl=en
export const regions = new Set(`AD AE AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR
BS BT BW BZ CA CC CD CF CG CH CI CK CL CM CO CR CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG
EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GQ GR GS GT GU GW GY HM HN
HR HT HU ID IE IL IM IN IO IQ IS IT JE JM JO JP KE KG KH KI KM KN KR KW KY KZ LA LB LC LI
LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MN MP MR MS MT MU MV MW MX MY MZ NA NC NE NF
NG NI NL NO NP NR NU NZ OM PA PE PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RW SA SB SC
SD SE SG SH SI SK SL SM SN SO SR SS ST SV SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS XK YE ZA ZM ZW`.split(/\s+/));
export const tag = " [Gemini网页可达]";

export async function readSnapshot(kv) {
  if (!kv) return null;
  try {
    const raw = await kv.get("GEMINI_CHECKS");
    if (raw == null) return null; // Not activated until the first successful probe.
    const data = JSON.parse(raw);
    const age = Date.now() - data.at;
    return age >= 0 && age < 8 * 3600000 ? data : {};
  } catch {
    return {};
  }
}

export async function readChecks(kv) {
  const snapshot = await readSnapshot(kv);
  return snapshot === null ? null : snapshot.results || {};
}

export function filterChecked(nodes, checks) {
  if (!checks) return nodes;
  return nodes.flatMap(node => {
    const result = checks[node.address + ":" + (node.port || 443)];
    if (!regions.has(result?.country) || result.restricted) return [];
    return [{ ...node, gemini: result.web === true }];
  });
}
