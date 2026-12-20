'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID, randomBytes } = require('node:crypto');
const express = require('express');
const { createAuthenticate, createOptionalAuth } = require('../src/middleware/auth');
const { createAuthenticateDevice, newDeviceToken } = require('../src/middleware/deviceAuth');
const { resolveGoogleUser } = require('../src/routes/auth');
const { incidentGate, requestReference, recoveryHeld, held, signedIn, unavailable } = require('../src/middleware/incident');
const { activeHolds, pseudonym, planChange, createStore, DAY } = require('../src/security/incidentStore');

const base = { revision: 0, holds: [] };
const hold = { ticket: 'IR-T01', action: 'hold', scope: 'changes', minutes: 10, tag: '' };
const release = { ticket: hold.ticket, action: 'release' };

async function appFixture(t) {
  const events = [], warnings = [];
  const key = randomBytes(32).toString('hex');
  let now = Math.floor(Date.now() / DAY) * DAY + 60_000;
  const state = { unavailable: false, full: false, effects: 0, policy: base, touches: 0 };
  const store = {
    current: async at => {
      if (state.stalled) return new Promise(() => {});
      if (state.unavailable) throw Error('private database detail');
      return { key, holds: activeHolds(state.policy, at) };
    },
    record: async event => {
      if (state.full) throw Error('private write failure');
      events.push(event);
    },
  };
  const app = express();
  app.set('trust proxy', 1);
  app.use(requestReference);
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use(incidentGate(() => store, { clock: () => now, deadlineMs: 15, warn: code => warnings.push(code) }));
  // Synthetic verified identities, independent of all provider credentials.
  const UserModel = { findById: id => ({ select: async () => ({ _id: id, role: 'admin', isActive: true }) }) };
  const DeviceModel = {
    exists: async () => true,
    findOne: async () => ({ _id: 'phone-a', user: 'owner', createdAt: now }),
    updateOne: async () => { state.touches++; },
  };
  const verifier = { verify: token => token === 'paired' ? { id: 'owner', dev: 'phone-a' } : { id: token } };
  const auth = { jwtImpl: verifier, UserModel, DeviceModel };
  app.use('/api/admin', createAuthenticate(auth));
  app.use('/api/orders', createOptionalAuth(auth));
  app.use('/api/device', createAuthenticateDevice({ DeviceModel, UserModel, now: () => now }));
  app.post('/api/auth/recovery', (req, res) => {
    if (!recoveryHeld(req, 'owner')) state.effects++;
    res.json({ ok: true });
  });
  app.get('/api/auth/google/callback', (req, res) => {
    if (held(req, 'owner')) return unavailable(res);
    signedIn(req, 'owner', 'customer');
    res.redirect('/return');
  });
  app.post('/api/auth/google', async (req, res) => {
    const model = { findOne: async () => ({ _id: 'owner', isActive: true, save: async () => { state.effects++; } }) };
    const user = await resolveGoogleUser({ email: 'user@example.test', id: 'test', verified_email: true }, 'admin',
      { UserModel: model, isHeld: id => held(req, id) });
    res.sendStatus(user ? 200 : 403);
  });
  app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
    // The original bytes still reach the provider verifier.
    assert.equal(req.body.toString(), '{ "demo" : 1 }');
    res.sendStatus(400);
  });
  app.use('/api/fail', (_req, res) => res.sendStatus(429));
  app.use((_req, res) => { state.effects++; res.json({ ok: true }); });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = (path, method = 'GET', bearer, body) => fetch('http://127.0.0.1:' + server.address().port + path, {
    method, body, headers: {
      'content-type': 'application/json', 'x-request-reference': 'not-the-real-reference', 'x-forwarded-for': '192.0.2.12',
      ...(bearer ? { authorization: 'Bearer ' + bearer } : {}),
    },
  });
  const apply = edit => { state.policy = planChange(state.policy, edit, now); };
  return { state, warnings, events, call, apply, advance: ms => { now += ms; } };
}

test('invalid, unbounded and adverse policy changes are refused', () => {
  const now = Date.now();
  for (const change of [{ minutes: 61 }, { minutes: -1 }, { minutes: 0.5 }, { ticket: 'customer@example.test' },
    { scope: 'other' }, { scope: 'account', tag: 'owner' }, { scope: 'device', tag: 'a'.repeat(24), minutes: 1441 }]) {
    assert.throws(() => planChange(base, { ...hold, ...change }, now));
  }
  const next = planChange(base, hold, now);
  assert.throws(() => planChange(next, hold, now));
  assert.throws(() => planChange(base, release, now));
  assert.throws(() => activeHolds({ revision: 1, holds: [null] }, now));
  assert.equal(activeHolds(next, now + 599_999).length, 1);
  assert.equal(activeHolds(next, now + 600_000).length, 0);
  const userTag = pseudonym('fixture', 'account', '123');
  assert.notEqual(userTag, pseudonym('fixture', 'device', '123'));
});

test('scoped and expired actions preserve liveness, checkout callbacks and unrelated routes', async t => {
  const h = await appFixture(t);
  h.apply({ ...hold, scope: 'admin' });
  assert.equal((await h.call('/api/Admin/visits', 'GET', 'owner')).status, 503);
  assert.equal((await h.call('/api/device/events', 'GET', newDeviceToken())).status, 503);
  assert.equal(h.state.effects, 0);
  assert.equal((await h.call('/api/products')).status, 200);
  h.apply({ ...hold, ticket: 'IR-T02', scope: 'changes' });
  h.apply(release);
  assert.equal((await h.call('/api/admin/visits', 'GET', 'owner')).status, 200);
  const denied = await h.call('/api/orders', 'POST', 'owner');
  assert.equal(denied.status, 503);
  assert.equal(denied.headers.get('retry-after'), '60');
  assert.equal(denied.headers.get('cache-control'), 'private, no-store');
  assert.doesNotMatch(await denied.text(), /IR-|hold|owner|policy/);
  assert.equal((await h.call('/api/auth/logout', 'POST')).status, 200);
  assert.equal((await h.call('/api/stripe/webhook', 'POST', null, '{ "demo" : 1 }')).status, 400);
  h.advance(600_000);
  assert.equal((await h.call('/api/orders', 'POST', 'owner')).status, 200);
  h.state.unavailable = true;
  assert.equal((await h.call('/api/health')).status, 200);
  assert.equal((await h.call('/api/orders', 'GET', 'owner')).status, 503);
  assert.equal((await h.call('/api/products')).status, 200);
  assert.equal((await h.call('/api/products', 'GET', 'owner')).status, 503);
  assert.equal((await h.call('/api/stripe/webhook', 'POST', null, '{ "demo" : 1 }')).status, 400);
  assert.deepEqual(h.warnings, ['incident_policy_unavailable']);
});

test('account containment follows required, optional, paired, and verified Google identity without attributing recovery to the target', async t => {
  const h = await appFixture(t);
  const first = await h.call('/api/admin/visits?private=details', 'GET', 'owner');
  const e = h.events[0];
  assert.equal(e.kind, 'privileged');
  assert.match(e.actor, /^[0-9a-f]{24}$/);
  assert.match(e.ref, /^[0-9a-f-]{36}$/);
  assert.equal(e.ref, first.headers.get('x-request-reference'));
  assert.doesNotMatch(JSON.stringify(e), /private|details|owner|visits|192\.0|127\.0|not-the-real/);
  h.apply({ ...hold, scope: 'account', tag: e.actor });
  const before = h.state.effects;
  const results = await Promise.all([h.call('/api/admin/visits', 'GET', 'owner'), h.call('/api/orders', 'POST', 'owner'),
    h.call('/api/device/events', 'GET', newDeviceToken()), h.call('/api/auth/google', 'POST'), h.call('/api/auth/recovery', 'POST')]);
  assert.deepEqual(results.map(r => r.status), [503, 503, 503, 403, 200]);
  assert.equal(h.state.touches, 0);
  assert.equal(h.state.effects, before);
  assert.equal(h.events.filter(e => e.kind === 'hold').length, 4);
  assert.equal((await h.call('/api/admin/visits', 'GET', 'other')).status, 200);
  h.apply(release);
  assert.equal((await h.call('/api/orders', 'POST', 'owner')).status, 200);
});

test('a paired phone can be isolated without blocking browser access or exposing the device credential', async t => {
  const h = await appFixture(t);
  const value = newDeviceToken();
  assert.equal((await h.call('/api/device/issue', 'POST', value)).status, 200);
  const e = h.events[0];
  assert.match(e.device, /^[a-f0-9]{24}$/);
  h.apply({ ...hold, scope: 'device', tag: e.device });
  assert.equal((await h.call('/api/device/issue', 'POST', value)).status, 503);
  assert.equal((await h.call('/api/admin/visits', 'GET', 'paired')).status, 503);
  assert.equal((await h.call('/api/admin/visits', 'GET', 'owner')).status, 200);
  assert.ok(!JSON.stringify(h.events).includes(value));
  assert.equal(h.state.touches, 1);
});

test('network tags change daily, expiry is automatic and an evidence write error never replays the request', async t => {
  const h = await appFixture(t);
  await h.call('/api/fail');
  const first = h.events.at(-1);
  assert.equal(first.kind, 'limited');
  h.apply({ ...hold, scope: 'source', tag: first.source });
  assert.equal((await h.call('/api/products')).status, 503);
  h.advance(DAY);
  assert.equal((await h.call('/api/fail')).status, 429);
  assert.notEqual(h.events.at(-1).source, first.source);
  h.state.full = true;
  assert.equal((await h.call('/api/admin/visits', 'POST', 'owner')).status, 200);
  assert.equal(h.state.effects, 1);
  assert.deepEqual(h.warnings, ['incident_signal_unavailable']);
});

test('durable holds survive restart, compare-and-set is exclusive, and event counts are atomic',
  { skip: !process.env.INCIDENT_TEST_PORT && 'requires a disposable local MongoDB' }, async t => {
    const { MongoClient } = require('mongodb');
    const port = process.env.INCIDENT_TEST_PORT;
    assert.match(port, /^[0-9]{4,5}$/);
    const client = new MongoClient('mongodb://127.0.0.1:' + port, { serverSelectionTimeoutMS: 4000 });
    await client.connect();
    t.after(() => client.close());
    const db = client.db('incident_fixture_' + randomBytes(6).toString('hex'));
    const store = createStore(db);
    await Promise.all([store.init(), createStore(db).init()]);
    const results = await Promise.allSettled([store.change(hold, 0), store.change({ ...hold, ticket: 'IR-T02', scope: 'admin' }, 0)]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const fresh = createStore(db);
    const original = await store.current(Date.now());
    await fresh.init();
    const after = await fresh.status();
    assert.equal(after.revision, 1);
    assert.equal(after.holds.length, 1);
    assert.ok(!JSON.stringify(after).includes(original.key));
    assert.ok(original.key === (await fresh.current(Date.now())).key);
    await assert.rejects(fresh.change({ action: 'release', ticket: after.holds[0].ticket }, 0));
    await assert.rejects(fresh.change({ action: 'release', ticket: after.holds[0].ticket }, 1, Date.now() + 90_000), /clock outside tolerance/);
    assert.equal((await fresh.change({ action: 'release', ticket: after.holds[0].ticket }, 1)).holds.length, 0);
    const at = Math.floor(Date.now() / 300_000) * 300_000;
    const events = Array.from({ length: 20 }, (_, i) => ({ kind: 'denied', area: 'admin', actor: '', device: '',
      source: 'c'.repeat(24), at: at + i, ref: randomUUID() }));
    await Promise.all([...events].reverse().map(e => fresh.record(e)));
    const rows = await fresh.recent(10, at + 100);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].hits, 20);
    assert.equal(rows[0].firstRef, events[0].ref);
    assert.equal(rows[0].lastRef, events.at(-1).ref);
    assert.equal((await fresh.recent(60, at + 8 * DAY)).length, 0);
    for (const kind of ['privileged', 'hold']) await fresh.record({ ...events[0], kind });
    const separate = await db.collection('incidentsignals').find({}, { projection: { kind: 1 } }).toArray();
    assert.equal(separate.length, 3);
    assert.ok(separate.find(r => r.kind === 'privileged')._id >= 3072);
    assert.ok(separate.find(r => r.kind === 'denied')._id < 2048);
    const future = events[0].at + 60000;
    const slot = separate.find(r => r.kind === 'denied')._id;
    await db.collection('incidentsignals').updateOne({ _id: slot }, { $set: { group: 'other', lastAt: future } });
    await fresh.record(events[0]);
    assert.equal((await db.collection('incidentsignals').findOne({ _id: slot })).lastAt, future);
    const indexes = await db.collection('incidentsignals').indexes();
    assert.ok(indexes.some(i => i.key.expiresAt === 1 && i.expireAfterSeconds === 0));
  });

test('an extension moves expiry forward in one revision, scoped sources stop at UTC midnight', () => {
  const now = 5 * DAY - 10000;
  const next = planChange(base, hold, now);
  const extend = { action: 'extend', ticket: hold.ticket, minutes: 15 };
  const longer = planChange(next, extend, now + 3000);
  assert.equal(longer.revision, 2);
  assert.equal(longer.holds[0].scope, hold.scope);
  assert.equal(activeHolds(longer, now + 600001).length, 1);
  assert.throws(() => planChange(longer, { ...extend, minutes: 5 }, now + 5000));
  assert.equal(next.holds[0].start, now);
  const source = { ...hold, scope: 'source', tag: 'a'.repeat(24) };
  assert.equal(planChange(base, source, now).holds[0].until, 5 * DAY);
  assert.throws(() => planChange(base, { ...source, minutes: 61 }, now));
  assert.throws(() => planChange(base, extend, now));
});

test('successful OAuth redirects and administrator activity keep independent evidence during a hold', async t => {
  const h = await appFixture(t);
  await h.call('/api/auth/google/callback');
  assert.equal(h.events.at(-1).kind, 'access');
  h.apply({ ...hold, scope: 'orders' });
  for (let i = 0; i < 63; i++) assert.equal((await h.call('/api/orders')).status, 503);
  assert.equal((await h.call('/api/admin/visits', 'GET', 'owner')).status, 200);
  assert.equal(h.events.filter(e => e.kind === 'hold').length, 60);
  assert.equal(h.events.at(-1).kind, 'privileged');
  assert.deepEqual(h.warnings, ['incident_signals_sampled']);
});

test('a stalled primary cannot strand responses and an invalid policy has a distinct operator warning', { timeout: 4000 }, async t => {
  const h = await appFixture(t);
  h.state.stalled = true;
  const results = await Promise.all([h.call('/api/products'), h.call('/api/orders', 'GET', 'owner'), h.call('/api/pages', 'POST')]);
  assert.deepEqual(results.map(r => r.status), [200, 503, 503]);
  assert.equal(h.state.effects, 1);
  assert.deepEqual(h.warnings, ['incident_policy_unavailable']);
  h.state.stalled = false;
  h.state.policy = { revision: 1, holds: [null] };
  h.advance(60000);
  assert.equal((await h.call('/api/admin/visits', 'GET', 'owner')).status, 503);
  assert.equal(h.warnings.at(-1), 'incident_policy_invalid');
});
