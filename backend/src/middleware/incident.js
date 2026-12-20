'use strict';

const { randomUUID } = require('node:crypto');
const { ipKeyGenerator } = require('express-rate-limit');
const { isIP } = require('node:net');
const { pseudonym, DAY } = require('../security/incidentStore');

const contexts = new WeakMap();

function requestReference(req, res, next) {
  res.set('X-Request-Reference', randomUUID());
  next();
}

function unavailable(res) {
  return res.status(503).set({ 'Cache-Control': 'private, no-store', 'Retry-After': '60' })
    .json({ error: 'Temporarily unavailable. Please try again shortly.' });
}

// Call only after credential validation. Use the verified user/device record,
// never a caller-provided account, device or forwarded identity header.
function held(req, userId, deviceId, role) {
  const ctx = contexts.get(req);
  if (!ctx) return false;
  ctx.actor = pseudonym(ctx.key, 'account', userId);
  if (deviceId) ctx.device = pseudonym(ctx.key, 'device', deviceId);
  ctx.held ||= ctx.holds.some(h => (role === 'admin' && h.scope === 'admin') ||
    (h.scope === 'account' && h.tag === ctx.actor) ||
    (h.scope === 'device' && h.tag === ctx.device));
  return ctx.held;
}

// Skip a password-reset delivery during an account hold without changing
// the generic public answer, or attributing the request to the account.
function recoveryHeld(req, id, role) {
  const ctx = contexts.get(req);
  return ctx?.holds.some(h => (role === 'admin' && h.scope === 'admin') ||
    (h.scope === 'account' && h.tag === pseudonym(ctx.key, 'account', id))) ?? false;
}

function signedIn(req, userId, role) {
  const ctx = contexts.get(req);
  if (!ctx) return;
  ctx.actor = pseudonym(ctx.key, 'account', userId);
  ctx.access = role === 'admin' ? 'privileged' : 'access';
}

function areaFor(path) {
  if (/^\/api\/admin(?:\/|$)/.test(path)) return 'admin';
  if (/^\/api\/device(?:\/|$)/.test(path)) return 'devices';
  if (/^\/api\/auth(?:\/|$)/.test(path)) return 'signins';
  if (/^\/api\/upload(?:\/|$)/.test(path)) return 'uploads';
  if (/^\/api\/(?:orders|payments|stripe|tracking|shipping)(?:\/|$)/.test(path)) return 'orders';
  return 'store';
}

function signal(ctx, status, write) {
  if (ctx.held) return 'hold';
  if (status === 429) return 'limited';
  if (status === 401 || status === 403) return 'denied';
  if (status >= 500) return 'failure';
  if (ctx.access && status >= 200 && status < 400) return ctx.access;
  if (status < 300 && ctx.actor && (ctx.area === 'admin' || (write && ['devices', 'uploads'].includes(ctx.area)))) return 'privileged';
  if (status < 300 && ctx.actor && write && ctx.area === 'signins') return 'access';
  return null;
}

function incidentGate(getStore, { clock = Date.now, warn = code => console.warn(code), deadlineMs = 2000 } = {}) {
  let minute = -1, lastWarning = -1;
  const counts = { hold: 0, privileged: 0, routine: 0 };
  return async (req, res, next) => {
    const path = req.path.toLowerCase().replace(/\/$/, '');
    const write = req.method !== 'GET' && req.method !== 'HEAD';
    // Preserve exact provider verification and the buyer's ability to sign out.
    if (!path.startsWith('/api/') || (req.method === 'POST' &&
      (path === '/api/stripe/webhook' || path === '/api/auth/logout'))) return next();
    const area = areaFor(path);
    const publicRead = !write && !req.headers.authorization && !req.headers.cookie &&
      /^\/api\/(?:products|pages|reviews)(?:\/|$)/.test(path);
    const at = clock();
    const ref = res.get('X-Request-Reference');
    let ctx, store;
    try {
      store = getStore();
      const read = store.current(at);
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Incident control deadline')), deadlineMs);
      });
      const { key, holds } = await Promise.race([read, deadline]).finally(() => clearTimeout(timer));
      const source = isIP(req.ip) ? pseudonym(key, 'source:' + Math.floor(at / DAY), ipKeyGenerator(req.ip, 64)) : '';
      ctx = { key, holds, source, actor: '', device: '', area, held: holds.some(h => h.scope === area ||
        (h.scope === 'source' && h.tag === source) || (h.scope === 'changes' && (write || area === 'signins')) ||
        (h.scope === 'private' && !publicRead)) };
      contexts.set(req, ctx);
    } catch (error) {
      const current = Math.floor(clock() / 60_000);
      if (lastWarning < current) {
        lastWarning = current;
        warn(/^Invalid incident (hold|control)$/.test(error?.message) ? 'incident_policy_invalid' : 'incident_policy_unavailable');
      }
      // Only explicitly public, anonymous catalogue reads may continue.
      return publicRead ? next() : unavailable(res);
    }
    res.once('finish', () => {
      const kind = signal(ctx, res.statusCode, write);
      if (!kind) return;
      const current = Math.floor(clock() / 60_000);
      if (current > minute) { minute = current; counts.hold = counts.privileged = counts.routine = 0; }
      const count = ++counts[kind === 'hold' || kind === 'privileged' ? kind : 'routine'];
      if (count > 60) {
        if (count === 61) warn('incident_signals_sampled');
        return;
      }
      const { source, actor, device } = ctx;
      store.record({ kind, area, source, actor, device, at, ref })
        .catch(() => warn('incident_signal_unavailable'));
    });
    return ctx.held ? unavailable(res) : next();
  };
}

module.exports = { requestReference, incidentGate, held, unavailable, recoveryHeld, signedIn };
