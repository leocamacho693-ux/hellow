const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'attendance.json');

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
let writeChain = Promise.resolve();
let activeRaffleTimer = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadState() {
  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) {
    return { attendees: [], winners: [] };
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      attendees: Array.isArray(parsed.attendees) ? parsed.attendees : [],
      winners: Array.isArray(parsed.winners) ? parsed.winners : [],
    };
  } catch (err) {
    console.error('Error leyendo attendance.json, iniciando vacío:', err.message);
  }
  return { attendees: [], winners: [] };
}

let state = loadState();
let activeRaffle = { status: 'idle' };

function persistState() {
  const snapshot = JSON.stringify(
    { attendees: state.attendees, winners: state.winners },
    null,
    2
  );
  writeChain = writeChain
    .then(() => fs.promises.writeFile(DATA_FILE, snapshot, 'utf8'))
    .catch((err) => console.error('Error guardando asistencia:', err));
  return writeChain;
}

function getSnapshot() {
  const attendees = state.attendees;
  const winners = state.winners;
  return {
    event: EVENT_INFO,
    total: attendees.length,
    latest: attendees.length > 0 ? attendees[attendees.length - 1] : null,
    attendees,
    winners,
    activeRaffle,
  };
}

function broadcastSSE(eventName, payload) {
  const data = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

function getNetworkAddresses() {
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
      } else if (lower.includes('vethernet') || lower.includes('wsl') || lower.includes('virtual') || lower.includes('vmware') || lower.includes('vbox')) {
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

function serveStatic(res, filePath) {
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(resolved, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    });
    res.end(content);
  });
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = reqUrl.pathname;

  if (req.method === 'GET' && pathname === '/') {
    serveStatic(res, path.join(PUBLIC_DIR, 'index.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/qr' || pathname === '/qr/')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'qr.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/pantalla' || pathname === '/pantalla/' || pathname === '/display')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'pantalla.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/scan' || pathname === '/scan/' || pathname === '/asistencia')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'scan.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/admin' || pathname === '/admin/')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'admin.html'));
    return;
  }
  if (req.method === 'GET' && (pathname === '/proyector' || pathname === '/proyector/')) {
    serveStatic(res, path.join(PUBLIC_DIR, 'proyector.html'));
    return;
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    sendJson(res, 200, getSnapshot());
    return;
  }

  if (req.method === 'GET' && pathname === '/api/attendee-by-token') {
    const token = (reqUrl.searchParams.get('token') || '').trim();
    const attendee = token ? state.attendees.find((a) => a.token === token) || null : null;
    sendJson(res, 200, { attendee });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/network-info') {
    const addresses = getNetworkAddresses();
    const fallbackUrl = `http://localhost:${PORT}`;
    sendJson(res, 200, {
      port: PORT,
      addresses,
      primaryUrl: addresses[0]?.url || fallbackUrl,
    });
    return;
  }

  if (req.method === 'GET' && pathname === '/api/qr') {
    const text = reqUrl.searchParams.get('text') || `${getNetworkAddresses()[0]?.url || `http://localhost:${PORT}`}/scan`;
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
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: init\ndata: ${JSON.stringify(getSnapshot())}\n\n`);
    sseClients.add(res);
    req.on('close', () => {
      sseClients.delete(res);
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

      if (clientToken) {
        const existing = state.attendees.find((a) => a.token === clientToken);
        if (existing) {
          sendJson(res, 200, {
            attendee: existing,
            total: state.attendees.length,
            duplicate: true,
          });
          return;
        }
      }

      if (source === 'qr-movil' && (!firstName || !lastName || !phone)) {
        sendJson(res, 400, { error: 'Por favor completa tu nombre, apellido y teléfono.' });
        return;
      }

      const fullName = [firstName, lastName].filter(Boolean).join(' ') || cleanName;
      const maxNumber = state.attendees.reduce((max, a) => Math.max(max, a.number), 0);
      const number = maxNumber + 1;
      const attendee = {
        number,
        label: `Asistente ${number}`,
        firstName,
        lastName,
        phone,
        name: fullName,
        token: clientToken || crypto.randomUUID(),
        checkedInAt: new Date().toISOString(),
        source,
      };

      state.attendees.push(attendee);
      await persistState();

      const snapshot = getSnapshot();
      broadcastSSE('checkin', {
        attendee,
        total: snapshot.total,
        latest: snapshot.latest,
        attendees: snapshot.attendees,
        winners: snapshot.winners,
      });

      sendJson(res, 201, {
        attendee,
        total: snapshot.total,
        duplicate: false,
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/attendee/')) {
    const numStr = pathname.slice('/api/attendee/'.length);
    const num = Number.parseInt(numStr, 10);
    if (!Number.isFinite(num)) {
      sendJson(res, 400, { error: 'Número de asistente inválido' });
      return;
    }
    try {
      const body = await readJsonBody(req);
      const attendee = state.attendees.find((a) => a.number === num);
      if (!attendee) {
        sendJson(res, 404, { error: 'Asistente no encontrado' });
        return;
      }
      if (typeof body.token === 'string' && attendee.token && body.token !== attendee.token) {
        sendJson(res, 403, { error: 'Token inválido' });
        return;
      }
      if (typeof body.firstName === 'string') {
        attendee.firstName = body.firstName.trim().slice(0, 50);
      }
      if (typeof body.lastName === 'string') {
        attendee.lastName = body.lastName.trim().slice(0, 50);
      }
      if (typeof body.phone === 'string') {
        attendee.phone = body.phone.trim().slice(0, 30);
      }
      if (typeof body.name === 'string') {
        attendee.name = body.name.trim().slice(0, 80);
      } else if (typeof body.firstName === 'string' || typeof body.lastName === 'string') {
        attendee.name = [attendee.firstName, attendee.lastName].filter(Boolean).join(' ');
      }
      await persistState();

      const snapshot = getSnapshot();
      broadcastSSE('update', {
        attendee,
        total: snapshot.total,
        latest: snapshot.latest,
        attendees: snapshot.attendees,
        winners: snapshot.winners,
      });
      sendJson(res, 200, { attendee, total: snapshot.total });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/attendee/')) {
    const numStr = pathname.slice('/api/attendee/'.length);
    const num = Number.parseInt(numStr, 10);
    if (!Number.isFinite(num)) {
      sendJson(res, 400, { error: 'Número de asistente inválido' });
      return;
    }
    const idx = state.attendees.findIndex((a) => a.number === num);
    if (idx === -1) {
      sendJson(res, 404, { error: 'Asistente no encontrado' });
      return;
    }
    state.attendees.splice(idx, 1);
    state.winners = state.winners.filter((w) => w.number !== num);
    await persistState();
    const snapshot = getSnapshot();
    broadcastSSE('update', snapshot);
    sendJson(res, 200, snapshot);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/raffle') {
    try {
      const body = await readJsonBody(req);
      const excludePrevious = body.excludePrevious !== false;
      const prizeName = typeof body.prizeName === 'string' ? body.prizeName.trim().slice(0, 80) : '';

      const winnerNums = new Set(state.winners.map((w) => w.number));
      const pool = excludePrevious
        ? state.attendees.filter((a) => !winnerNums.has(a.number))
        : state.attendees;

      if (pool.length === 0) {
        sendJson(res, 400, {
          error: state.attendees.length === 0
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
        prizeName: prizeName || `Premio #${state.winners.length + 1}`,
        drawnAt: new Date().toISOString(),
      };

      state.winners.push(winner);
      await persistState();

      const spinDurationMs = Math.min(6500, Math.max(3000, pool.length * 95 + 1000));
      const compactPool = pool.map((a) => ({
        number: a.number,
        label: a.label,
        name: [a.firstName, a.lastName].filter(Boolean).join(' ') || a.name || '',
      }));

      if (activeRaffleTimer) {
        clearTimeout(activeRaffleTimer);
        activeRaffleTimer = null;
      }

      activeRaffle = {
        status: 'spinning',
        prizeName: winner.prizeName,
        durationMs: spinDurationMs,
        pool: compactPool,
        startedAt: Date.now(),
      };

      const snapshot = getSnapshot();

      broadcastSSE('raffle-start', activeRaffle);

      activeRaffleTimer = setTimeout(() => {
        activeRaffleTimer = null;
        activeRaffle = {
          status: 'winner',
          winner,
          prizeName: winner.prizeName,
          shownAt: Date.now(),
        };
        const latestSnapshot = getSnapshot();
        broadcastSSE('raffle', {
          winner,
          winners: latestSnapshot.winners,
          attendees: latestSnapshot.attendees,
          total: latestSnapshot.total,
          latest: latestSnapshot.latest,
          activeRaffle,
        });
      }, spinDurationMs);

      sendJson(res, 200, {
        winner,
        winners: snapshot.winners,
        eligibleCount: excludePrevious ? pool.length - 1 : pool.length,
        durationMs: spinDurationMs,
      });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/raffle/dismiss') {
    if (activeRaffleTimer) {
      clearTimeout(activeRaffleTimer);
      activeRaffleTimer = null;
    }
    activeRaffle = { status: 'idle' };
    broadcastSSE('raffle-dismiss', { activeRaffle });
    sendJson(res, 200, { ok: true, activeRaffle });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/raffle/clear') {
    if (activeRaffleTimer) {
      clearTimeout(activeRaffleTimer);
      activeRaffleTimer = null;
    }
    activeRaffle = { status: 'idle' };
    state.winners = [];
    await persistState();
    const snapshot = getSnapshot();
    broadcastSSE('raffle', snapshot);
    broadcastSSE('raffle-dismiss', { activeRaffle });
    sendJson(res, 200, snapshot);
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reset') {
    if (activeRaffleTimer) {
      clearTimeout(activeRaffleTimer);
      activeRaffleTimer = null;
    }
    activeRaffle = { status: 'idle' };
    state.attendees = [];
    state.winners = [];
    await persistState();
    const snapshot = getSnapshot();
    broadcastSSE('reset', snapshot);
    sendJson(res, 200, snapshot);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/export.csv') {
    const header = 'Numero,Etiqueta,Nombre,Apellido,Telefono,Hora,Origen\n';
    const rows = state.attendees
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
    serveStatic(res, path.join(PUBLIC_DIR, safePath));
    return;
  }

  res.writeHead(405);
  res.end('Method Not Allowed');
});

setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(': heartbeat\n\n');
    } catch {
      sseClients.delete(res);
    }
  }
}, 20000).unref();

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
