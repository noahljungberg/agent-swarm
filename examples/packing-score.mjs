// Trusted, deterministic example. A candidate is JSON data. Never load a candidate as code.
import { readFileSync } from 'node:fs';

const weights = [9, 8, 7, 6, 5, 5, 4, 3, 2, 1];
function score(raw) {
  if (raw.length > 10_000) return -1;
  let bins;
  try {
    bins = JSON.parse(raw);
  } catch {
    return -1;
  }
  if (!Array.isArray(bins) || !bins.length || bins.length > weights.length) return -1;
  const seen = new Set();
  for (const bin of bins) {
    if (!Array.isArray(bin) || bin.length < 1) return -1;
    let size = 0;
    for (const id of bin) {
      if (!Number.isInteger(id) || id < 0 || id >= weights.length || seen.has(id)) return -1;
      seen.add(id);
      size += weights[id];
    }
    if (size > 10) return -1;
  }
  return seen.size === weights.length ? weights.length - bins.length : -1;
}

console.log(score(readFileSync(0, 'utf8')));
