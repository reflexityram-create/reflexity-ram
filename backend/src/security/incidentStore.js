'use strict';

const { randomBytes, createHmac, createHash } = require('node:crypto');

const DAY = 86_400_000;
const scopes = new Set(['admin', 'devices', 'uploads', 'orders', 'signins', 'changes', 'private', 'account', 'device', 'source']);
const tagged = new Set(['account', 'device', 'source']);
const ticket = /^IR-[A-Z0-9]{3,18}$/;
const CONTROL = 'v1';

// A single primary read for each covered request. No process-local hold cache.
function activeHolds(row, now) {
  if (!row || !Number.isSafeInteger(row.revision) || row.revision < 0 ||
      !Array.isArray(row.holds) || row.holds.length > 24) throw Error('Invalid incident control');
  const seen = new Set();
  for (const h of row.holds) {
    if (!h || Object.keys(h).sort().join() !== 'scope,start,tag,ticket,until' ||
        typeof h.ticket !== 'string' || !ticket.test(h.ticket) || seen.has(h.ticket) ||
        !scopes.has(h.scope) || typeof h.tag !== 'string' ||
        (tagged.has(h.scope) ? !/^[a-f0-9]{24}$/.test(h.tag) : h.tag !== '') ||
        !Number.isSafeInteger(h.start) || h.start < 0 || h.start > now + 60_000 ||
        !Number.isSafeInteger(h.until) || h.until <= h.start ||
        h.until - h.start > (['device', 'account'].includes(h.scope) ? DAY : 3_600_000) ||
        (h.scope === 'source' && h.until > (Math.floor(h.start / DAY) + 1) * DAY)) {
      throw Error('Invalid incident hold');
    }
    seen.add(h.ticket);
  }
  return row.holds.filter(h => h.until > now);
}

function planChange(row, edit, now) {
  const active = activeHolds(row, now);
  if (!edit || typeof edit.ticket !== 'string' || !ticket.test(edit.ticket)) throw Error('Use an opaque IR ticket');
  const found = active.find(h => h.ticket === edit.ticket);
  if (edit.action === 'release') {
    if (!found) throw Error('No matching active hold');
  } else {
    const extending = edit.action === 'extend';
    if (extending ? !found : edit.action !== 'hold' || found) throw Error('Invalid action or ticket');
    const { scope, tag } = extending ? found : edit;
    if (!Number.isInteger(edit.minutes) || edit.minutes < 1 ||
        edit.minutes > (['device', 'account'].includes(scope) ? 1440 : 60) ||
        (!extending && active.some(h => h.scope === scope && h.tag === tag))) throw Error('Invalid or duplicate hold');
    const end = now + edit.minutes * 60_000;
    const until = scope === 'source' ? Math.min(end, (Math.floor(now / DAY) + 1) * DAY) : end;
    if (extending) {
      if (until <= found.until) throw Error('Extension must increase expiry');
      active[active.indexOf(found)] = { ...found, start: now, until };
    } else {
      active.push({ ticket: edit.ticket, scope, tag, start: now, until });
    }
  }
  const holds = edit.action === 'release' ? active.filter(h => h.ticket !== edit.ticket) : active;
  const revision = row.revision + 1;
  activeHolds({ holds, revision }, now);
  return { holds, revision, receipt: { revision, at: now, action: edit.action, ticket: edit.ticket } };
}

function pseudonym(key, kind, value) {
  return createHmac('sha256', key).update(kind + '|' + String(value)).digest('hex').slice(0, 24);
}

function createStore(db) {
  const control = db.collection('incidentcontrols');
  const signals = db.collection('incidentsignals');
  const primary = { readPreference: 'primary', maxTimeMS: 2500 };
  async function init() {
    // Initialization never replaces a live key or hold, including during rolling restarts.
    try {
      await control.updateOne({ _id: CONTROL }, { $setOnInsert: {
        tagKey: randomBytes(32).toString('hex'), revision: 0, holds: [], changes: [],
      } }, { upsert: true });
    } catch (e) { if (e.code !== 11000) throw e; }
    await signals.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await current(Date.now());
  }

  async function current(now) {
    const row = await control.findOne({ _id: CONTROL }, { readPreference: 'primary', timeoutMS: 1750, projection: { revision: 1, holds: 1, tagKey: 1 } });
    if (typeof row?.tagKey !== 'string' || !/^[a-f0-9]{64}$/.test(row.tagKey)) throw Error('Incident control unavailable');
    return { key: row.tagKey, holds: activeHolds(row, now) };
  }

  // Only operator tooling calls these methods. The web app has no policy-edit route.
  async function status(now = Date.now()) {
    const row = await control.findOne({ _id: CONTROL }, { ...primary, projection: { revision: 1, holds: 1, changes: 1 } });
    const holds = activeHolds(row, now);
    return { revision: row.revision, holds, changes: row.changes.slice(-12) };
  }

  async function change(edit, expectedRevision, now = Date.now()) {
    const before = await status(now);
    if (before.revision !== expectedRevision) throw Error('Incident policy changed. Read the current state.');
    const next = planChange(before, edit, now);
    // A machine with a bad clock cannot commit a hold that all servers reject.
    const result = await control.updateOne({ _id: CONTROL, revision: expectedRevision,
      $expr: { $lte: [{ $abs: { $subtract: ['$$NOW', new Date(now)] } }, 30_000] } }, {
      $set: { revision: next.revision, holds: next.holds },
      $push: { changes: { $each: [next.receipt], $slice: -128 } },
    }, { writeConcern: { w: 'majority', wtimeoutMS: 5000 } });
    if (result.modifiedCount !== 1) {
      if ((await status()).revision === expectedRevision) throw Error('Operator clock outside tolerance');
      throw Error('Incident policy changed. Read the current state.');
    }
    const after = await status(now);
    if (after.revision !== next.revision || JSON.stringify(after.holds) !== JSON.stringify(next.holds)) {
      throw Error('Read back current holds before any retry');
    }
    return after;
  }

  // At most 4,096 small aggregate slots plus a seven-day TTL. Colliding groups
  // replace an older slot. Counts are investigative indicators, not a full audit.
  async function record({ kind, area, source, actor, device, at, ref }) {
    const group = [Math.floor(at / 300_000), kind, area, source, actor, device].join('|');
    const hash = parseInt(createHash('sha256').update(group).digest('hex').slice(0, 3), 16);
    // Hold traffic cannot evict administrator evidence or ordinary denials.
    const slot = kind === 'privileged' ? 3072 + hash % 1024 : kind === 'hold' ? 2048 + hash % 1024 : hash % 2048;
    const literal = value => ({ $literal: value });
    const same = { $eq: ['$group', literal(group)] };
    const earlier = { $and: [same, { $lte: ['$firstAt', at] }] };
    const later = { $and: [same, { $gt: ['$lastAt', at] }] };
    const stage = { $set: {
      group: literal(group), area: literal(area), kind: literal(kind), source: literal(source), actor: literal(actor), device: literal(device),
      hits: { $cond: [same, { $min: [65535, { $add: ['$hits', 1] }] }, 1] },
      firstAt: { $cond: [earlier, '$firstAt', at] }, firstRef: { $cond: [earlier, '$firstRef', literal(ref)] },
      lastAt: { $cond: [later, '$lastAt', at] }, lastRef: { $cond: [later, '$lastRef', literal(ref)] },
      expiresAt: { $cond: [later, '$expiresAt', new Date(at + 7 * DAY)] },
    } };
    // A delayed event in a different group must never overwrite newer evidence.
    const update = [{ $replaceWith: { $cond: [{ $or: [same, { $lte: [{ $ifNull: ['$lastAt', 0] }, at] }] },
      { $mergeObjects: ['$$ROOT', stage.$set] }, '$$ROOT'] } }];
    try { await signals.updateOne({ _id: slot }, update, { upsert: true, maxTimeMS: 2500 }); }
    catch (e) {
      if (e.code !== 11000) throw e;
      await signals.updateOne({ _id: slot }, update, { maxTimeMS: 2500 });
    }
  }

  async function recent(minutes, now = Date.now()) {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 1440) throw Error('Invalid time window');
    return signals.find({ lastAt: { $gte: now - minutes * 60_000, $lte: now } },
      { ...primary, projection: { _id: 0, area: 1, kind: 1, source: 1, actor: 1, device: 1, hits: 1,
        firstAt: 1, lastAt: 1, firstRef: 1, lastRef: 1 } }).sort({ lastAt: -1 }).limit(4096).toArray();
  }
  return { init, current, status, change, record, recent };
}
module.exports = { activeHolds, planChange, createStore, pseudonym, DAY };
