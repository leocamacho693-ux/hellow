const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');
const store = require('./lib/store');
const adminHtml = require('./api/_views/admin');
const adminLoginHtml = require('./api/_views/admin-login');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || 'HelloWorld2026';
const SESSION_SECRET = process.env.SESSION_SECRET
  ? process.env.SESSION_SECRET
  : crypto
      .createHash('sha256')
      .update(
        `${process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || ''}:${ADMIN_USER}:${ADMIN_PASS}:hwc2026`
      )
      .digest('hex');

const SESSION_COOKIE = 'hwc_admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const EVENT_INFO = {
  title: 'Hello World;',
  subtitle: 'Cup 2026',
  date: 'Viernes 11 de diciembre',
  location: 'San Cristóbal, Táchira',
  tag: '> anuncio_oficial',
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const sseClients = new Set();
let activeRaffleTimer = null;

function sha256Buffer(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest();
}

function safeEqual(a, b) {
  return crypto.timingSafeEqual(sha256Buffer(a), sha256Buffer(b));
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function createSessionToken(username) {
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_MS }),
    'utf8'
  ).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function getAdminSession(req) {
  const cookies = parseCookies(req);
  const raw = cookies[SESSION_COOKIE];
  if (!raw || typeof raw !== 'string') return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) return null;
    return { username: String(parsed.u || ADMIN_USER) };
  } catch {
    return null;
  }
}

function requireAdmin(req, res) {
  const session = getAdminSession(req);
  if (!session) {
    sendJson(res, 401, { error: 'Sesión de administrador requerida' });
    return null;
  }
  return session;
}

function stripPrivateAttendee(a) {
  if (!a) return a;
  const { phone, token, ...rest } = a;
  return rest;
}

function sanitizePayloadForPublic(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const out = { ...payload };
  if (Array.isArray(out.attendees)) out.attendees = out.attendees.map(stripPrivateAttendee);
  if (out.latest) out.latest = stripPrivateAttendee(out.latest);
  if (out.attendee) out.attendee = stripPrivateAttendee(out.attendee);
  if (Array.isArray(out.winners)) out.winners = out.winners.map(stripPrivateAttendee);
  if (out.winner) out.winner = stripPrivateAttendee(out.winner);
  if (out.activeRaffle && out.activeRaffle.winner) {
    out.activeRaffle = {
      ...out.activeRaffle,
      winner: stripPrivateAttendee(out.activeRaffle.winner),
    };
  }
  return out;
}

function resolveRaffleAndWinners(rawState) {
  const ar = rawState.activeRaffle || { status: 'idle' };
  const now = Date.now();
  let resolvedRaffle = { status: 'idle' };
  let visibleWinners = rawState.winners || [];

  if (ar.status === 'active') {
    if (now < ar.revealAt) {
      resolvedRaffle = {
        status: 'spinning',
        prizeName: ar.prizeName,
        durationMs: ar.durationMs,
        remainingMs: Math.max(0, ar.revealAt - now),
        pool: ar.pool || [],
        startedAt: ar.startedAt,
        revealAt: ar.revealAt,
      };
      if (ar.winner) {
        visibleWinners = visibleWinners.filter((w) => w.id !== ar.winner.id);
      }
    } else if (ar.winner) {
      resolvedRaffle = {
        status: 'winner',
        winner: ar.winner,
        prizeName: ar.prizeName,
        startedAt: ar.startedAt,
        revealAt: ar.revealAt,
      };
    }
  } else if (ar.status === 'spinning' || ar.status === 'winner') {
    resolvedRaffle = ar;
  }

  return { resolvedRaffle, visibleWinners };
}

function buildSnapshot(rawState, isAdmin = true) {
  const attendees = rawState.attendees || [];
  const { resolvedRaffle, visibleWinners } = resolveRaffleAndWinners(rawState);
  const snap = {
    event: EVENT_INFO,
    total: attendees.length,
    latest: attendees.length > 0 ? attendees[attendees.length - 1] : null,
    attendees,
    winners: visibleWinners,
    activeRaffle: resolvedRaffle,
    transport: store.IS_VERCEL ? 'polling' : 'sse',
    redisConfigured: store.HAS_REDIS,
  };
  return isAdmin ? snap : sanitizePayloadForPublic(snap);
}

function broadcastSSE(eventName, payload) {
  if (store.IS_VERCEL) return;
  const adminFrame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  const publicFrame = `event: ${eventName}\ndata: ${JSON.stringify(sanitizePayloadForPublic(payload))}\n\n`;
  for (const client of sseClients) {
    try {
      client.res.write(client.isAdmin ? adminFrame : publicFrame);
    } catch {
      sseClients.delete(client);
    }
  }
}

function getNetworkAddresses() {
  if (store.IS_VERCEL) return [];
  const interfaces = os.networkInterfaces();
  const candidates = [];

  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const info of addrs) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const lower = name.toLowerCase();
      let priority = 2;
      if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')) {
        priority = 0;
      } else if (lower.includes('ethernet') || lower.includes('eth')) {
        priority = 1;
      } else if (
        lower.includes('vethernet') ||
        lower.includes('wsl') ||
        lower.includes('virtual') ||
        lower.includes('vmware') ||
        lower.includes('vbox')
      ) {
        priority = 5;
      }
      if (info.address.startsWith('192.168.') || info.address.startsWith('10.')) {
        priority -= 0.5;
      }
      candidates.push({
        name,
        address: info.address,
        url: `http://${info.address}:${PORT}`,
        priority,
      });
    }
  }

  candidates.sort((a, b) => a.priority - b.priority);
  return candidates.map(({ name, address, url }) => ({ name, address, url }));
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  if (req.body && typeof req.body === 'object') {
    return Promise.resolve(req.body);
  }
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

async function serveFile(res, baseDir, filePath) {
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(baseDir)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const content = await fs.promises.readFile(resolved);
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    });
    res.end(content);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function getRequestOrigin(req) {
  const proto = req.headers['x-forwarded-proto'] || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

function buildCookieHeader(value, maxAgeSec, req) {
  const proto = String(req.headers['x-forwarded-proto'] || '');
  const secure = proto === 'https' ? '; Secure' : '';
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secure}`;
}

async function handleRequest(req, res) {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  if (req.method === 'GET' && pathname === '/') {
    await serveFile(res, PUBLIC_DIR, path.join(PUBLIC_DIR, 'index.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/qr' || pathname === '/qr/')) {
    await serveFile(res, PUBLIC_DIR, path.join(PUBLIC_DIR, 'qr.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/pantalla' || pathname === '/pantalla/' || pathname === '/display')) {
    await serveFile(res, PUBLIC_DIR, path.join(PUBLIC_DIR, 'pantalla.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/scan' || pathname === '/scan/' || pathname === '/asistencia')) {
    await serveFile(res, PUBLIC_DIR, path.join(PUBLIC_DIR, 'scan.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/proyector' || pathname === '/proyector/')) {
    await serveFile(res, PUBLIC_DIR, path.join(PUBLIC_DIR, 'proyector.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/admin/login' || pathname === '/admin/login/' || pathname === '/admin-login.html')) {
    if (getAdminSession(req)) {
      res.writeHead(302, { Location: '/admin' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(adminLoginHtml);
    return;
  }
  if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/' || pathname === '/admin.html')) {
    if (!getAdminSession(req)) {
      res.writeHead(302, { Location: '/admin/login' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(adminHtml);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/admin/login') {
    try {
      const body = await readJsonBody(req);
      const username = typeof body.username === 'string' ? body.username.trim() : '';
      const password = typeof body.password === 'string' ? body.password : '';
      if (!safeEqual(username, ADMIN_USER) || !safeEqual(password, ADMIN_PASS)) {
        sendJson(res, 401, { error: 'Usuario o contraseña incorrectos.' });
        return;
      }
      const token = createSessionToken(username);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Set-Cookie': buildCookieHeader(token, Math.floor(SESSION_TTL_MS / 1000), req),
      });
      res.end(JSON.stringify({ ok: true, username }));
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/admin/logout') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': buildCookieHeader('', 0, req),
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/admin/me') {
    const session = getAdminSession(req);
    sendJson(res, 200, { authenticated: Boolean(session), username: session ? session.username : null });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/ping') {
    sendJson(res, 200, { ok: true, build: 'v5', vercel: store.IS_VERCEL, redis: store.HAS_REDIS });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    try {
      const rawState = await store.getState();
      sendJson(res, 200, buildSnapshot(rawState, Boolean(getAdminSession(req))));
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/attendee-by-token') {
    try {
      const token = (reqUrl.searchParams.get('token') || '').trim();
      const attendee = await store.findByToken(token);
      sendJson(res, 200, { attendee });
    } catch (err) {
      sendJson(res, 500, { error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/network-info') {
    const addresses = getNetworkAddresses();
    const fallbackUrl = getRequestOrigin(req);
    sendJson(res, 200, {
      port: PORT,
      addresses,
      primaryUrl: addresses[0]?.url || fallbackUrl,
      isVercel: store.IS_VERCEL,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/qr') {
    const text =
      reqUrl.searchParams.get('text') ||
      `${getNetworkAddresses()[0]?.url || getRequestOrigin(req)}/scan`;
    try {
      const svg = await QRCode.toString(text, {
        type: 'svg',
        errorCorrectionLevel: 'H',
        margin: 2,
        color: {
          dark: '#071430',
          light: '#ffffff',
        },
      });
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(svg);
    } catch (err) {
      sendJson(res, 500, { error: 'No se pudo generar el QR', detail: err.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/events') {
    if (store.IS_VERCEL) {
      sendJson(res, 410, { error: 'SSE disabled on serverless, use /api/state' });
      return;
    }
    const isAdmin = Boolean(getAdminSession(req));
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    try {
      const rawState = await store.getState();
      res.write(`event: init\ndata: ${JSON.stringify(buildSnapshot(rawState, isAdmin))}\n\n`);
    } catch {
      res.write(`event: init\ndata: ${JSON.stringify({ total: 0, attendees: [], winners: [] })}\n\n`);
    }
    const client = { res, isAdmin };
    sseClients.add(client);
    req.on('close', () => {
      sseClients.delete(client);
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/checkin') {
    try {
      const body = await readJsonBody(req);
      const firstName = typeof body.firstName === 'string' ? body.firstName.trim().slice(0, 50) : '';
      const lastName = typeof body.lastName === 'string' ? body.lastName.trim().slice(0, 50) : '';
      const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 30) : '';
      const cleanName = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
      const source = typeof body.source === 'string' ? body.source.slice(0, 32) : 'qr';
      const clientToken = typeof body.token === 'string' ? body.token.trim().slice(0, 64) : '';

      if (source === 'admin' && !requireAdmin(req, res)) {
        return;
      }

      if (source === 'qr-movil' || source === 'admin') {
        if (firstName.length < 2 || lastName.length < 2) {
          sendJson(res, 400, { error: 'Ingresa un nombre y apellido válidos (mínimo 2 letras).' });
          return;
        }
        if (!store.isValidVenezuelanPhone(phone)) {
          sendJson(res, 400, {
            error: 'Ingresa un teléfono venezolano válido (0412, 0414, 0424, 0416, 0426 o 0422 + 7 dígitos).',
          });
          return;
        }
      }

      const fullName = [firstName, lastName].filter(Boolean).join(' ') || cleanName;
      const result = await store.addAttendee({
        firstName,
        lastName,
        phone,
        name: fullName,
        token: clientToken || crypto.randomUUID(),
        source,
      });

      if (result.conflict) {
        sendJson(res, 409, { error: result.error, duplicateField: result.field });
        return;
      }

      if (result.duplicate) {
        sendJson(res, 200, result);
        return;
      }

      const rawState = await store.getState();
      const snap = buildSnapshot(rawState, true);
      broadcastSSE('checkin', {
        attendee: result.attendee,
        total: snap.total,
        latest: snap.latest,
        attendees: snap.attendees,
        winners: snap.winners,
        activeRaffle: snap.activeRaffle,
      });

      sendJson(res, 201, result);
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/attendee/')) {
    const num = Number.parseInt(pathname.slice('/api/attendee/'.length), 10);
    if (!Number.isFinite(num)) {
      sendJson(res, 400, { error: 'Número de asistente inválido' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const rawState = await store.getState();
      const target = rawState.attendees.find((a) => a.number === num);
      if (!target) {
        sendJson(res, 404, { error: 'Asistente no encontrado' });
        return;
      }
      const isAdmin = Boolean(getAdminSession(req));
      const hasValidToken = typeof body.token === 'string' && target.token && body.token === target.token;
      if (!isAdmin && !hasValidToken) {
        sendJson(res, 401, { error: 'No autorizado' });
        return;
      }

      const patch = {};
      if (typeof body.firstName === 'string') patch.firstName = body.firstName.trim().slice(0, 50);
      if (typeof body.lastName === 'string') patch.lastName = body.lastName.trim().slice(0, 50);
      if (typeof body.phone === 'string') patch.phone = body.phone.trim().slice(0, 30);
      if (typeof body.name === 'string') {
        patch.name = body.name.trim().slice(0, 80);
      } else if ('firstName' in patch || 'lastName' in patch) {
        const nextFirst = 'firstName' in patch ? patch.firstName : target.firstName;
        const nextLast = 'lastName' in patch ? patch.lastName : target.lastName;
        patch.name = [nextFirst, nextLast].filter(Boolean).join(' ');
      }

      const updated = await store.updateAttendee(num, patch);
      const nextState = await store.getState();
      const snap = buildSnapshot(nextState, true);
      broadcastSSE('update', {
        attendee: updated,
        total: snap.total,
        latest: snap.latest,
        attendees: snap.attendees,
        winners: snap.winners,
        activeRaffle: snap.activeRaffle,
      });
      sendJson(res, 200, { attendee: updated, total: snap.total });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/attendee/')) {
    if (!requireAdmin(req, res)) return;
    const num = Number.parseInt(pathname.slice('/api/attendee/'.length), 10);
    if (!Number.isFinite(num)) {
      sendJson(res, 400, { error: 'Número de asistente inválido' });
      return;
    }
    const updatedState = await store.deleteAttendee(num);
    if (!updatedState) {
      sendJson(res, 404, { error: 'Asistente no encontrado' });
      return;
    }
    const snap = buildSnapshot(updatedState, true);
    broadcastSSE('update', snap);
    sendJson(res, 200, snap);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/admin/renumber') {
    if (!requireAdmin(req, res)) return;
    const updatedState = await store.renumberAttendees();
    const snap = buildSnapshot(updatedState, true);
    broadcastSSE('update', snap);
    sendJson(res, 200, snap);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/raffle') {
    if (!requireAdmin(req, res)) return;
    try {
      const body = await readJsonBody(req);
      const excludePrevious = body.excludePrevious !== false;
      const prizeName = typeof body.prizeName === 'string' ? body.prizeName.trim().slice(0, 80) : '';

      const rawState = await store.getState();
      const winnerNums = new Set(rawState.winners.map((w) => w.number));
      const namedAttendees = rawState.attendees.filter((a) =>
        Boolean([a.firstName, a.lastName].filter(Boolean).join(' ') || a.name)
      );
      const pool = excludePrevious
        ? namedAttendees.filter((a) => !winnerNums.has(a.number))
        : namedAttendees;

      if (pool.length === 0) {
        sendJson(res, 400, {
          error:
            rawState.attendees.length === 0
              ? 'No hay asistentes inscritos para sortear.'
              : 'Todos los asistentes ya ganaron un premio. Desactiva la exclusión o limpia el historial de ganadores.',
        });
        return;
      }

      const picked = pool[crypto.randomInt(pool.length)];
      const fullName = [picked.firstName, picked.lastName].filter(Boolean).join(' ') || picked.name || '';
      const winner = {
        id: crypto.randomUUID(),
        number: picked.number,
        label: picked.label,
        firstName: picked.firstName || '',
        lastName: picked.lastName || '',
        phone: picked.phone || '',
        name: fullName,
        prizeName: prizeName || `Premio #${rawState.winners.length + 1}`,
        drawnAt: new Date().toISOString(),
      };

      const spinDurationMs = Math.min(6500, Math.max(3000, pool.length * 95 + 1000));
      const compactPool = pool.map((a) => ({
        number: a.number,
        label: a.label,
        name: [a.firstName, a.lastName].filter(Boolean).join(' ') || a.name || '',
      }));

      const now = Date.now();
      const rawRaffle = {
        status: 'active',
        startedAt: now,
        revealAt: now + spinDurationMs,
        durationMs: spinDurationMs,
        prizeName: winner.prizeName,
        pool: compactPool,
        winner,
      };

      const nextState = await store.saveWinnerAndRaffle(winner, rawRaffle);

      if (!store.IS_VERCEL) {
        if (activeRaffleTimer) {
          clearTimeout(activeRaffleTimer);
          activeRaffleTimer = null;
        }

        broadcastSSE('raffle-start', {
          status: 'spinning',
          prizeName: winner.prizeName,
          durationMs: spinDurationMs,
          pool: compactPool,
          startedAt: now,
          revealAt: rawRaffle.revealAt,
        });

        activeRaffleTimer = setTimeout(async () => {
          activeRaffleTimer = null;
          try {
            const latestRaw = await store.getState();
            const latestSnap = buildSnapshot(latestRaw, true);
            broadcastSSE('raffle', {
              winner,
              winners: latestSnap.winners,
              attendees: latestSnap.attendees,
              total: latestSnap.total,
              latest: latestSnap.latest,
              activeRaffle: latestSnap.activeRaffle,
            });
          } catch {}
        }, spinDurationMs);
      }

      sendJson(res, 200, {
        winner,
        winners: nextState.winners,
        eligibleCount: excludePrevious ? pool.length - 1 : pool.length,
        durationMs: spinDurationMs,
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/raffle/dismiss') {
    if (!requireAdmin(req, res)) return;
    if (activeRaffleTimer) {
      clearTimeout(activeRaffleTimer);
      activeRaffleTimer = null;
    }
    await store.setActiveRaffle({ status: 'idle' });
    broadcastSSE('raffle-dismiss', { activeRaffle: { status: 'idle' } });
    sendJson(res, 200, { ok: true, activeRaffle: { status: 'idle' } });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/raffle/clear') {
    if (!requireAdmin(req, res)) return;
    if (activeRaffleTimer) {
      clearTimeout(activeRaffleTimer);
      activeRaffleTimer = null;
    }
    const nextState = await store.clearWinners();
    const snap = buildSnapshot(nextState, true);
    broadcastSSE('raffle', snap);
    broadcastSSE('raffle-dismiss', { activeRaffle: { status: 'idle' } });
    sendJson(res, 200, snap);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reset') {
    if (!requireAdmin(req, res)) return;
    if (activeRaffleTimer) {
      clearTimeout(activeRaffleTimer);
      activeRaffleTimer = null;
    }
    const emptyState = await store.resetAll();
    const snap = buildSnapshot(emptyState, true);
    broadcastSSE('reset', snap);
    sendJson(res, 200, snap);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/export.csv') {
    if (!requireAdmin(req, res)) return;
    const rawState = await store.getState();
    const header = 'Numero,Etiqueta,Nombre,Apellido,Telefono,Hora,Origen\n';
    const rows = rawState.attendees
      .map((a) =>
        [
          csvEscape(a.number),
          csvEscape(a.label),
          csvEscape(a.firstName || a.name || ''),
          csvEscape(a.lastName || ''),
          csvEscape(a.phone || ''),
          csvEscape(a.checkedInAt),
          csvEscape(a.source || 'qr'),
        ].join(',')
      )
      .join('\n');
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="asistencia-hello-world-cup-2026.csv"',
    });
    res.end('\uFEFF' + header + rows);
    return;
  }

  if (req.method === 'GET') {
    const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    await serveFile(res, PUBLIC_DIR, path.join(PUBLIC_DIR, safePath));
    return;
  }

  res.writeHead(405);
  res.end('Method Not Allowed');
}

function startSseHeartbeat() {
  if (store.IS_VERCEL) return null;
  return setInterval(() => {
    for (const client of sseClients) {
      try {
        client.res.write(': heartbeat\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 20000).unref();
}

async function appHandler(req, res) {
  try {
    await handleRequest(req, res);
  } catch (err) {
    console.error('Handler error:', err);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Error interno del servidor', detail: err.message }));
    }
  }
}

appHandler.PORT = PORT;
appHandler.handleRequest = handleRequest;
appHandler.getNetworkAddresses = getNetworkAddresses;
appHandler.startSseHeartbeat = startSseHeartbeat;

if (require.main === module) {
  const http = require('http');
  const HOST = '0.0.0.0';
  const server = http.createServer(appHandler);
  startSseHeartbeat();
  server.listen(PORT, HOST, () => {
    const addrs = getNetworkAddresses();
    console.log(`\n> Hello World; Cup 2026 - Sistema de Asistencia QR`);
    console.log(`  Local:    http://localhost:${PORT}`);
    for (const item of addrs) {
      console.log(`  Red (${item.name}): ${item.url}`);
    }
    console.log(`\n  Frontends disponibles:`);
    console.log(`  - Panel Principal : /`);
    console.log(`  - Panel Admin     : /admin`);
    console.log(`  - Pantalla QR     : /qr`);
    console.log(`  - Proyector       : /proyector`);
    console.log(`  - Pantalla En Vivo: /pantalla`);
    console.log(`  - Escaneo Móvil   : /scan\n`);
  });
}

module.exports = appHandler;
