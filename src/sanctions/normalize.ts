/** Name normalization and fuzzy similarity used by sanctions screening. */

const COMBINING = /[\u0300-\u036f]/g;
const NON_ALNUM = /[^\p{L}\p{N}]+/gu;
const WS = /\s+/g;

export function normalizeName(value: string): string {
  const s = String(value ?? "")
    .normalize("NFKD")
    .replace(COMBINING, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(NON_ALNUM, " ")
    .replace(WS, " ")
    .trim();
  return s;
}

export function tokenize(normalized: string): string[] {
  return normalized.split(" ").filter(Boolean);
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = new Array<number>(b.length + 1);
  const cur = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return prev[b.length];
}

export function levenshteinSimilarity(a: string, b: string): number {
  if (!a && !b) return 1;
  const max = Math.max(a.length, b.length);
  if (!max) return 1;
  return 1 - levenshtein(a, b) / max;
}

export function jaro(a: string, b: string): number {
  if (a === b) return 1;
  const al = a.length;
  const bl = b.length;
  if (!al || !bl) return 0;
  const matchDist = Math.max(0, Math.floor(Math.max(al, bl) / 2) - 1);
  const aMatch = new Array<boolean>(al).fill(false);
  const bMatch = new Array<boolean>(bl).fill(false);
  let matches = 0;
  for (let i = 0; i < al; i++) {
    const start = Math.max(0, i - matchDist);
    const end = Math.min(i + matchDist + 1, bl);
    for (let j = start; j < end; j++) {
      if (bMatch[j] || a[i] !== b[j]) continue;
      aMatch[i] = true;
      bMatch[j] = true;
      matches++;
      break;
    }
  }
  if (!matches) return 0;
  let t = 0;
  let k = 0;
  for (let i = 0; i < al; i++) {
    if (!aMatch[i]) continue;
    while (!bMatch[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const transpositions = t / 2;
  return (matches / al + matches / bl + (matches - transpositions) / matches) / 3;
}

export function jaroWinkler(a: string, b: string, prefixScale = 0.1): number {
  const j = jaro(a, b);
  let prefix = 0;
  const maxPrefix = Math.min(4, a.length, b.length);
  while (prefix < maxPrefix && a[prefix] === b[prefix]) prefix++;
  return j + prefix * prefixScale * (1 - j);
}

function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4 && jaroWinkler(a, b) >= 0.88) return true;
  return false;
}

export function tokenOverlapScore(queryTokens: string[], nameTokens: string[]): number {
  if (!queryTokens.length || !nameTokens.length) return 0;
  let hit = 0;
  const used = new Set<number>();
  for (const t of queryTokens) {
    const idx = nameTokens.findIndex((n, i) => !used.has(i) && tokensMatch(t, n));
    if (idx >= 0) {
      hit++;
      used.add(idx);
    }
  }
  const coverage = hit / queryTokens.length;
  const jaccard = hit / new Set([...queryTokens, ...nameTokens]).size;
  const lastQuery = queryTokens[queryTokens.length - 1];
  const lastNameHit = nameTokens.some((n) => tokensMatch(lastQuery, n));
  if (coverage === 1 && queryTokens.length >= 2) return Math.max(0.93, 0.85 + 0.15 * jaccard);
  if (coverage === 1 && queryTokens.length === 1) {
    // Single-token exact token hit (e.g. "Putin", "Wagner") is a strong screening signal.
    return nameTokens.length <= 3 ? 0.96 : 0.9;
  }
  if (coverage >= 0.67 && queryTokens.length >= 2 && lastNameHit) return 0.84 + 0.1 * coverage;
  if (coverage >= 0.67 && queryTokens.length >= 2) return 0.8 + 0.1 * coverage;
  return 0.55 * coverage + 0.25 * jaccard;
}

export function combinedScore(queryNorm: string, nameNorm: string): number {
  if (!queryNorm || !nameNorm) return 0;
  if (queryNorm === nameNorm) return 1;
  const qTokens = tokenize(queryNorm);
  const nTokens = tokenize(nameNorm);
  const jw = jaroWinkler(queryNorm, nameNorm);
  const lev = levenshteinSimilarity(queryNorm, nameNorm);
  const tok = tokenOverlapScore(qTokens, nTokens);
  // Contained full-string match, e.g. "IRGC" inside a longer official name.
  let contained = 0;
  const shorter = Math.min(queryNorm.length, nameNorm.length);
  const longer = Math.max(queryNorm.length, nameNorm.length);
  if (shorter >= 5 && (nameNorm.includes(queryNorm) || queryNorm.includes(nameNorm))) {
    contained = 0.82 + 0.18 * (shorter / longer);
  }
  return Math.max(jw, lev, tok, contained);
}
