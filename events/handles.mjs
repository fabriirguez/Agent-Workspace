// Display handles ("S-XXXXXX", "A-XXXXXX") derived one-way from the keyed
// pseudonyms stored in the log. They are stable across refreshes and server
// processes (same pseudonym, same handle) but reveal neither the pseudonym nor
// the original identifier.
//
// Collisions (30-bit handles) are resolved without ever moving a handle from
// one pseudonym to another: a handle claimed by two or more pseudonyms at a
// level is withdrawn ("burned") for everyone, and the colliding pseudonyms
// move to the next level (rehash with a salt). A pseudonym that holds its
// level-0 handle therefore keeps it whatever other pseudonyms appear, so a
// stale request for a handle can never resolve to a different agent (except
// through a new, independent 30-bit collision at the level the handle was
// first issued, which is negligible).
import { createHash } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const MAX_LEVEL = 16;

export function encodeHandle(prefix, pseudonym, salt = 0) {
  const digest = createHash('sha256').update(`agent-workspace-handle:${pseudonym}:${salt}`).digest();
  let bits = digest.readUInt32BE(0);
  let out = '';
  for (let i = 0; i < 6; i++) {
    out += ALPHABET[bits >>> 27];
    bits = (bits << 5) >>> 0;
  }
  return `${prefix}-${out}`;
}

/** Assigns unique handles to a set of pseudonyms. Returns Map<pseudonym, handle>. */
export function assignHandles(prefix, pseudonyms) {
  const map = new Map();
  const used = new Set();
  const burned = new Set();
  let pending = [...new Set(pseudonyms)].sort();
  for (let level = 0; pending.length && level < MAX_LEVEL; level++) {
    const claims = new Map();
    for (const p of pending) {
      const h = encodeHandle(prefix, p, level);
      if (claims.has(h)) claims.get(h).push(p); else claims.set(h, [p]);
    }
    const next = [];
    for (const [h, owners] of claims) {
      if (owners.length === 1 && !used.has(h) && !burned.has(h)) { map.set(owners[0], h); used.add(h); }
      else { burned.add(h); next.push(...owners); }
    }
    pending = next;
  }
  if (pending.length) throw new Error('handle space exhausted');
  return map;
}
