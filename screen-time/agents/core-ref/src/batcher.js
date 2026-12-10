// Batcher: builds usage upload batches. Spec 3.1 (totals, whole days, 150 items, window, 8 days, 512 KB),
// spec 5 "Agent schedule" (hourly floor, oldest first).
import { classifyDay, OTHER_APP } from './classifier.js';
import { addDays } from './time.js';

export const MAX_ITEMS_PER_DAY = 150;
export const MAX_DAYS_PER_BATCH = 8;
export const MAX_BODY_BYTES = 512 * 1024;
export const MIN_INTERVAL_SEC = 3600;

/** At most one new batch per max(upload_interval_sec, 3600 s) AND never two in the same clock hour. */
export function canBuildNow(nowMs, lastBuildAtMs, uploadIntervalSec) {
  if (lastBuildAtMs == null) return true;
  if (nowMs < lastBuildAtMs) return false; // clock went backwards: the agent re-anchors lastBuildAt (D2)
  const interval = Math.max(uploadIntervalSec || 0, MIN_INTERVAL_SEC) * 1000;
  if (nowMs - lastBuildAtMs < interval) return false;
  return Math.floor(nowMs / 3600000) !== Math.floor(lastBuildAtMs / 3600000);
}

/** The 8 dates the agent keeps: today and the 7 previous days (spec 3.1, 5). */
export function windowDays(today) {
  return Array.from({ length: 8 }, (_, i) => addDays(today, i - 7));
}

/** Items for one day as RUNNING TOTALS in whole minutes (floor), largest first, `_other` last. */
export function dayItems(dayMs, apps, ctx) {
  const classified = classifyDay(dayMs, apps, ctx);
  let named = [];
  let other = 0;
  for (const [key, v] of classified) {
    const minutes = Math.floor(v.ms / 60000);
    if (key === OTHER_APP) { other += minutes; continue; }
    if (minutes < 1) continue;
    const item = { key, minutes };
    if (v.label) item.label = v.label;
    named.push(item);
  }
  named.sort((a, b) => b.minutes - a.minutes || (a.key < b.key ? -1 : 1));
  // Overflow: keep the 149 largest named apps, fold the rest into `_other` (spec 3.1 "Whole days").
  if (named.length + (other > 0 ? 1 : 0) > MAX_ITEMS_PER_DAY) {
    for (const x of named.slice(MAX_ITEMS_PER_DAY - 1)) other += x.minutes;
    named = named.slice(0, MAX_ITEMS_PER_DAY - 1);
  }
  if (other > 0) named.push({ key: OTHER_APP, minutes: other });
  return named;
}

/**
 * Build the next batch from local counters, or null if nothing changed since the last acknowledged upload.
 * A day is (re)sent when its item list differs from what the server last acknowledged (`acked[day]`), oldest first,
 * at most 8 days and at most `maxBytes`. A day is never split across batches.
 */
export function buildBatch({ sampler, today, acked = {}, config, ctx, usagePermission, agentVersion, batchId, seq, sentAt, maxBytes = MAX_BODY_BYTES }) {
  const hashes = {};
  const days = [];
  for (const day of windowDays(today)) {
    const raw = sampler.days[day];
    if (!raw && acked[day] === undefined) continue;
    const items = raw ? dayItems(raw, sampler.apps, { ...ctx, mode: config.usage_detail }) : [];
    const hash = JSON.stringify(items);
    if (acked[day] === hash) continue;
    if (items.length === 0 && acked[day] === undefined) continue; // nothing to say about an empty, never-sent day
    days.push({ day, items });
    hashes[day] = hash;
  }
  const batch = {
    batch_id: batchId,
    seq,
    sent_at: sentAt,
    config_version: config.config_version,
    usage_detail: config.usage_detail,
    catalog_version: config.catalog_version,
    never_upload_version: config.never_upload_version,
    agent: { version: agentVersion, usage_permission: usagePermission },
    days: days.slice(0, MAX_DAYS_PER_BATCH),
  };
  while (batch.days.length > 0 && Buffer.byteLength(JSON.stringify(batch)) > maxBytes) batch.days.pop(); // newest wait for next hour
  if (batch.days.length === 0) return null;
  const sent = {};
  for (const d of batch.days) sent[d.day] = hashes[d.day];
  return { batch, hashes: sent };
}
