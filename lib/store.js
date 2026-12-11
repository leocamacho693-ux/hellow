const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DATA_FILE = path.join(DATA_DIR, 'attendance.json');

const REDIS_URL = (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const REDIS_TOKEN = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '';
const HAS_REDIS = Boolean(REDIS_URL && REDIS_TOKEN);
const IS_VERCEL = Boolean(process.env.VERCEL || process.env.VERCEL_ENV);

const KEY_SEQ = 'hwc2026:seq';
const KEY_ATTENDEES = 'hwc2026:attendees';
const KEY_WINNERS = 'hwc2026:winners';
const KEY_ACTIVE_RAFFLE = 'hwc2026:activeRaffle';

let localWriteChain = Promise.resolve();
let localCache = null;

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadLocalState() {
  if (localCache) return localCache;
  if (IS_VERCEL && !HAS_REDIS) {
    // Ephemeral fallback in /tmp only if Redis was not configured yet
    localCache = { attendees: [], winners: [], activeRaffle: { status: 'idle' } };
    return localCache;
  }
  ensureDataDir();
  if (!fs.existsSync(DATA_FILE)) {
    localCache = { attendees: [], winners: [], activeRaffle: { status: 'idle' } };
    return localCache;
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    localCache = {
      attendees: Array.isArray(parsed.attendees) ? parsed.attendees : [],
      winners: Array.isArray(parsed.winners) ? parsed.winners : [],
      activeRaffle: parsed.activeRaffle && typeof parsed.activeRaffle === 'object'
        ? parsed.activeRaffle
        : { status: 'idle' },
    };
  } catch {
    localCache = { attendees: [], winners: [], activeRaffle: { status: 'idle' } };
  }
  return localCache;
}

function saveLocalState(nextState) {
  localCache = nextState;
  if (IS_VERCEL && !HAS_REDIS) {
    return Promise.resolve();
  }
  ensureDataDir();
  const snapshot = JSON.stringify(
    {
      attendees: nextState.attendees,
      winners: nextState.winners,
    },
    null,
    2
  );
  localWriteChain = localWriteChain
    .then(() => fs.promises.writeFile(DATA_FILE, snapshot, 'utf8'))
    .catch((err) => console.error('Error guardando asistencia:', err));
  return localWriteChain;
}

async function redisCommand(commandArgs) {
  const res = await fetch(REDIS_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commandArgs),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Redis error (${res.status}): ${text}`);
  }
  const data = await res.json();
  if (data.error) throw new Error(`Redis command error: ${data.error}`);
  return data.result;
}

async function redisPipeline(commands) {
  const res = await fetch(`${REDIS_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Redis pipeline error (${res.status}): ${text}`);
  }
  const results = await res.json();
  return results.map((item) => {
    if (item && item.error) throw new Error(`Redis pipeline item error: ${item.error}`);
    return item ? item.result : null;
  });
}

function parseJsonSafe(raw, fallback) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function getState() {
  if (!HAS_REDIS) {
    return loadLocalState();
  }
  const [rawAttendees, rawWinners, rawActive] = await redisPipeline([
    ['LRANGE', KEY_ATTENDEES, '0', '-1'],
    ['GET', KEY_WINNERS],
    ['GET', KEY_ACTIVE_RAFFLE],
  ]);

  const attendees = Array.isArray(rawAttendees)
    ? rawAttendees.map((item) => parseJsonSafe(item, null)).filter(Boolean)
    : [];
  const winners = parseJsonSafe(rawWinners, []);
  const activeRaffle = parseJsonSafe(rawActive, { status: 'idle' });

  return {
    attendees: Array.isArray(attendees) ? attendees : [],
    winners: Array.isArray(winners) ? winners : [],
    activeRaffle: activeRaffle && typeof activeRaffle === 'object' ? activeRaffle : { status: 'idle' },
  };
}

async function findByToken(token) {
  if (!token) return null;
  const current = await getState();
  return current.attendees.find((a) => a.token === token) || null;
}

async function addAttendee({ firstName, lastName, phone, name, token, source }) {
  if (!HAS_REDIS) {
    const current = loadLocalState();
    if (token) {
      const existing = current.attendees.find((a) => a.token === token);
      if (existing) {
        return { attendee: existing, total: current.attendees.length, duplicate: true };
      }
    }
    const maxNum = current.attendees.reduce((max, a) => Math.max(max, a.number), 0);
    const number = maxNum + 1;
    const attendee = {
      number,
      label: `Asistente ${number}`,
      firstName,
      lastName,
      phone,
      name,
      token,
      checkedInAt: new Date().toISOString(),
      source,
    };
    current.attendees.push(attendee);
    await saveLocalState(current);
    return { attendee, total: current.attendees.length, duplicate: false };
  }

  if (token) {
    const existing = await findByToken(token);
    if (existing) {
      const current = await getState();
      return { attendee: existing, total: current.attendees.length, duplicate: true };
    }
  }

  const number = Number(await redisCommand(['INCR', KEY_SEQ]));
  const attendee = {
    number,
    label: `Asistente ${number}`,
    firstName,
    lastName,
    phone,
    name,
    token,
    checkedInAt: new Date().toISOString(),
    source,
  };
  const total = Number(await redisCommand(['RPUSH', KEY_ATTENDEES, JSON.stringify(attendee)]));
  return { attendee, total, duplicate: false };
}

async function rewriteAttendeesRedis(attendees) {
  const cmds = [['DEL', KEY_ATTENDEES]];
  if (attendees.length > 0) {
    cmds.push(['RPUSH', KEY_ATTENDEES, ...attendees.map((a) => JSON.stringify(a))]);
  }
  await redisPipeline(cmds);
}

async function updateAttendee(number, patch) {
  const current = await getState();
  const attendee = current.attendees.find((a) => a.number === number);
  if (!attendee) return null;
  Object.assign(attendee, patch);

  if (!HAS_REDIS) {
    await saveLocalState(current);
    return attendee;
  }
  await rewriteAttendeesRedis(current.attendees);
  return attendee;
}

async function deleteAttendee(number) {
  const current = await getState();
  const idx = current.attendees.findIndex((a) => a.number === number);
  if (idx === -1) return null;
  current.attendees.splice(idx, 1);
  current.winners = current.winners.filter((w) => w.number !== number);

  if (!HAS_REDIS) {
    await saveLocalState(current);
    return current;
  }
  await rewriteAttendeesRedis(current.attendees);
  await redisCommand(['SET', KEY_WINNERS, JSON.stringify(current.winners)]);
  return current;
}

async function saveWinnerAndRaffle(winner, activeRaffle) {
  const current = await getState();
  current.winners.push(winner);
  current.activeRaffle = activeRaffle;

  if (!HAS_REDIS) {
    await saveLocalState(current);
    return current;
  }
  await redisPipeline([
    ['SET', KEY_WINNERS, JSON.stringify(current.winners)],
    ['SET', KEY_ACTIVE_RAFFLE, JSON.stringify(activeRaffle)],
  ]);
  return current;
}

async function setActiveRaffle(activeRaffle) {
  if (!HAS_REDIS) {
    const current = loadLocalState();
    current.activeRaffle = activeRaffle;
    return current;
  }
  await redisCommand(['SET', KEY_ACTIVE_RAFFLE, JSON.stringify(activeRaffle)]);
  return getState();
}

async function clearWinners() {
  if (!HAS_REDIS) {
    const current = loadLocalState();
    current.winners = [];
    current.activeRaffle = { status: 'idle' };
    await saveLocalState(current);
    return current;
  }
  await redisPipeline([
    ['SET', KEY_WINNERS, JSON.stringify([])],
    ['SET', KEY_ACTIVE_RAFFLE, JSON.stringify({ status: 'idle' })],
  ]);
  return getState();
}

async function resetAll() {
  if (!HAS_REDIS) {
    const empty = { attendees: [], winners: [], activeRaffle: { status: 'idle' } };
    await saveLocalState(empty);
    return empty;
  }
  await redisPipeline([
    ['DEL', KEY_ATTENDEES],
    ['SET', KEY_SEQ, '0'],
    ['SET', KEY_WINNERS, JSON.stringify([])],
    ['SET', KEY_ACTIVE_RAFFLE, JSON.stringify({ status: 'idle' })],
  ]);
  return { attendees: [], winners: [], activeRaffle: { status: 'idle' } };
}

module.exports = {
  HAS_REDIS,
  IS_VERCEL,
  getState,
  findByToken,
  addAttendee,
  updateAttendee,
  deleteAttendee,
  saveWinnerAndRaffle,
  setActiveRaffle,
  clearWinners,
  resetAll,
};
