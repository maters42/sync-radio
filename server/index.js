import 'dotenv/config';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { JsonStore } from './db.js';
import { Accounts, ROLE_LABEL, rankOf } from './auth.js';
import { Radio } from './store.js';
import { Community } from './community.js';
import { TARGET_PRANKS, GLOBAL_PRANKS, isTargetPrank, isGlobalPrank } from './pranks.js';
import { resolveTrack } from './resolver.js';
import { DiscordBot } from './discord.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const PORT = Number(process.env.PORT) || 3000;
const ROOM_PASSWORD = process.env.ROOM_PASSWORD || '';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SUPERADMIN_PASSWORD = process.env.SUPERADMIN_PASSWORD || '';

/** Список clientId из .env: "a,b,c" → массив. */
function clientIdList(value) {
  return String(value || '')
    .split(/[,;\s]+/)
    .map((id) => id.trim())
    .filter((id) => /^[A-Za-z0-9_-]{16,64}$/.test(id));
}

// Эти clientId всегда получают роль при входе — даже если state.json потеряется.
const OWNER_CLIENT_IDS = clientIdList(process.env.OWNER_CLIENT_IDS);
const SUPERADMIN_CLIENT_IDS = clientIdList(process.env.SUPERADMIN_CLIENT_IDS);
// На хостинге (Render/Fly/VPS) папку для данных задают через DATA_DIR,
// чтобы подключить постоянный диск. Локально — обычная папка data/.
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(rootDir, 'data');

// ------------------------------------------------------------------- портал
// Настройки «портала Discord-сервера». Всё необязательное — есть разумные
// значения по умолчанию, чтобы сайт выглядел хорошо без .env.
const PORTAL = {
  name: (process.env.SERVER_NAME || 'Sync Radio').slice(0, 40),
  tagline: (
    process.env.SERVER_TAGLINE ||
    'Портал нашего Discord-сервера — музыка, друзья и хорошее настроение'
  ).slice(0, 160),
  invite: process.env.DISCORD_INVITE || '',
  rules: String(process.env.SERVER_RULES || '')
    .split('|')
    .map((rule) => rule.trim())
    .filter(Boolean)
    .slice(0, 12),
};
const SERVER_STARTED_AT = Date.now();

// ------------------------------------------------------------------ состояние

const store = new JsonStore(path.join(DATA_DIR, 'state.json'), {
  users: {},
  radio: {},
  community: {},
});
const accounts = new Accounts(store, {
  adminPassword: ADMIN_PASSWORD,
  superPassword: SUPERADMIN_PASSWORD,
  ownerIds: OWNER_CLIENT_IDS,
  superIds: SUPERADMIN_CLIENT_IDS,
});

const radio = new Radio();
radio.restore(store.data.radio || {});

const community = new Community();
community.restore(store.data.community || {});

const bot = new DiscordBot(radio, {
  token: process.env.DISCORD_TOKEN || '',
  clientId: process.env.CLIENT_ID || '',
  voiceChannelId: process.env.VOICE_CHANNEL_ID || '',
  textChannelId: process.env.TEXT_CHANNEL_ID || '',
});

function persist() {
  store.data.radio = radio.serialize();
  store.data.community = community.serialize();
  store.save();
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' } });

app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(rootDir, 'public')));

// ------------------------------------------------------------------ helpers

const onlineUsers = new Map(); // socket.id -> account

function publicUser(user) {
  return {
    id: user.id,
    name: user.name,
    color: user.color,
    role: user.role,
    roleLabel: ROLE_LABEL[user.role] || 'Слушатель',
    tracksAdded: user.tracksAdded || 0,
    createdAt: user.createdAt || null,
  };
}

function userFrom(socket) {
  return onlineUsers.get(socket.id) || null;
}

function onlineList() {
  const seen = new Map();
  for (const user of onlineUsers.values()) seen.set(user.id, publicUser(user));
  return [...seen.values()];
}

function membersList() {
  const onlineIds = new Set(onlineList().map((user) => user.id));
  return accounts
    .list()
    .filter((user) => !user.banned)
    .slice(0, 300)
    .map((user) => ({
      ...publicUser(user),
      online: onlineIds.has(user.id),
      lastSeenAt: user.lastSeenAt || null,
    }));
}

function statePayload(socket) {
  const me = socket ? userFrom(socket) : null;
  return {
    ...radio.snapshot(),
    users: onlineList(),
    members: membersList(),
    community: community.snapshot(),
    me: me ? publicUser(me) : null,
    portal: PORTAL,
    leaderboard: accounts.leaderboard(),
    stats: {
      ...radio.stats,
      uptime: Math.round((Date.now() - SERVER_STARTED_AT) / 1000),
      startedAt: SERVER_STARTED_AT,
    },
    serverTime: Date.now(),
  };
}

function broadcast() {
  io.emit('state', statePayload(null));
  persist();
}

function sendError(socket, message) {
  socket.emit('error-message', message);
}

/** Все сокеты конкретного пользователя (человек может сидеть с двух устройств). */
function socketsOf(userId) {
  const list = [];
  for (const [socketId, online] of onlineUsers.entries()) {
    if (online.id === userId) list.push(socketId);
  }
  return list;
}

function emitToUser(userId, event, payload) {
  for (const socketId of socketsOf(userId)) io.to(socketId).emit(event, payload);
}

function isModerator(user) {
  return accounts.isModerator(user);
}

function isOwner(user) {
  return accounts.isOwner(user);
}

function isSuperAdmin(user) {
  return accounts.isSuperAdmin(user);
}

function normalizeClientId(value) {
  const id = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
  return id;
}

function localAddresses() {
  const list = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        list.push(`http://${entry.address}:${PORT}`);
      }
    }
  }
  return list;
}

function checkRoomPassword(socket) {
  if (!ROOM_PASSWORD) return true;
  return socket.handshake.auth?.password === ROOM_PASSWORD;
}

/** Модерация через REST (панель Discord, интеграции). */
function requireModerator(req, res, next) {
  const clientId = req.get('x-client-id') || '';
  const user = accounts.get(clientId);
  if (!accounts.isModerator(user)) {
    return res.status(403).json({ ok: false, error: 'Нет прав. Войдите как администратор.' });
  }
  req.user = user;
  next();
}

// ------------------------------------------------------------ socket.io API

io.use((socket, next) => {
  if (!checkRoomPassword(socket)) return next(new Error('Неверный пароль комнаты'));
  const clientId = normalizeClientId(socket.handshake.auth?.clientId);
  if (!clientId) return next(new Error('Не удалось определить устройство — обновите страницу'));
  socket.data.clientId = clientId;
  next();
});

io.on('connection', (socket) => {
  radio.setListeners(onlineList().length);

  socket.on('hello', (payload = {}, ack) => {
    const name = String(payload.name || '').trim().slice(0, 24) || 'Гость';
    const color = /^#[0-9a-f]{6}$/i.test(payload.color || '') ? payload.color : '#8b5cf6';

    const { user, banned } = accounts.touch(socket.data.clientId, name, color);
    if (banned) {
      socket.emit('banned', 'Вас заблокировали в этой комнате');
      socket.disconnect(true);
      return;
    }

    // Закреплённые в .env роли выдаются при каждом входе.
    const account = accounts.applyEnvRole(socket.data.clientId) || user;

    onlineUsers.set(socket.id, account);
    radio.setListeners(onlineList().length);
    radio.log(`${name} в комнате`, 'join');

    socket.emit('you', publicUser(account));
    if (typeof ack === 'function') ack({ ok: true, me: publicUser(account) });
    broadcast();
  });

  socket.on('add-track', async (payload = {}, ack) => {
    const reply = (result) => (typeof ack === 'function' ? ack(result) : undefined);
    const user = userFrom(socket);
    if (!user) return reply({ ok: false, error: 'Сначала войдите в комнату' });
    if (user.banned) return reply({ ok: false, error: 'Вы заблокированы' });

    try {
      const track = await resolveTrack(payload.query);
      if (radio.queue.length >= 200) throw new Error('Очередь переполнена');
      const item = radio.enqueue(track, user);
      accounts.addTrack(user.id);
      broadcast();
      reply({ ok: true, track: item });
    } catch (error) {
      reply({ ok: false, error: error.message });
      sendError(socket, error.message);
    }
  });

  socket.on('remove-track', (id, ack) => {
    const user = userFrom(socket);
    const track = radio.queue.find((t) => t.id === String(id));
    if (!user || !track) return ack?.({ ok: false });
    const own = track.addedBy?.id === user.id;
    if (!own && !isModerator(user)) {
      sendError(socket, 'Можно убирать только свои треки. Чужой трек уберёт администратор.');
      return ack?.({ ok: false });
    }
    const ok = radio.remove(String(id), user);
    broadcast();
    ack?.({ ok });
  });

  socket.on('play-now', (id, ack) => {
    const user = userFrom(socket);
    const track = radio.queue.find((t) => t.id === String(id));
    if (!user || !track) return ack?.({ ok: false });
    const own = track.addedBy?.id === user.id;
    if (!own && !isModerator(user)) {
      sendError(socket, 'Ставить чужие треки вперёд может только администратор.');
      return ack?.({ ok: false });
    }
    const ok = radio.playNow(String(id), user);
    broadcast();
    ack?.({ ok });
  });

  socket.on('clear-queue', () => {
    const user = userFrom(socket);
    if (!isModerator(user)) return sendError(socket, 'Очищать очередь может только администратор');
    radio.clear(user);
    broadcast();
  });

  socket.on('skip', () => {
    const user = userFrom(socket);
    if (!user) return;

    // У админов приоритет: пропуск мгновенный, без голосования.
    if (isModerator(user)) {
      radio.next('skip');
      radio.log(`${user.name} (админ) пропустил трек`, 'skip');
      broadcast();
      return;
    }

    const result = radio.voteSkip(socket.id);
    if (result.skipped) {
      radio.log(`${user.name} запустил пропуск трека`, 'skip');
    } else {
      radio.log(`${user.name} голосует за пропуск (${result.votes}/${result.needed})`, 'skip');
    }
    broadcast();
  });

  socket.on('toggle-pause', (force) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return sendError(socket, 'Ставить на паузу может только администратор');

    const shouldPause = typeof force === 'boolean' ? force : !radio.paused;
    if (shouldPause) {
      radio.pause();
      radio.log(`${user.name} поставил на паузу`, 'pause');
    } else {
      radio.resume();
      radio.log(`${user.name} продолжил воспроизведение`, 'pause');
    }
    broadcast();
  });

  socket.on('set-source', (source) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return sendError(socket, 'Переключать источник звука может только администратор');
    try {
      radio.setSource(source, user);
    } catch (error) {
      sendError(socket, error.message);
    }
    broadcast();
  });

  socket.on('track-ended', (payload = {}) => {
    radio.onTrackEnd('browser', payload.videoId);
    broadcast();
  });

  socket.on('track-duration', (payload = {}) => {
    radio.setDuration(String(payload.videoId || ''), payload.duration);
    broadcast();
  });

  // Реакции на текущий трек: летят пузырьками у всех в комнате.
  const REACTIONS = ['❤️', '🔥', '😂', '💀', '🎉', '👏'];
  socket.on('react', (payload = {}) => {
    const user = userFrom(socket);
    if (!user) return;
    const emoji = String(payload.emoji || '');
    if (!REACTIONS.includes(emoji)) return;
    io.emit('reaction', {
      id: randomUUID(),
      emoji,
      name: user.name,
      color: user.color,
    });
  });

  // ------------------------------------------------- общественная жизнь
  // Чат, афиша и голосования — общие для канала, а не только для музыки.

  socket.on('chat-send', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!user) return ack?.({ ok: false, error: 'Сначала войдите в комнату' });
    try {
      const message = community.addMessage(user, payload.text);
      broadcast();
      ack?.({ ok: true, message });
    } catch (error) {
      ack?.({ ok: false, error: error.message });
    }
  });

  socket.on('event-add', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) {
      return ack?.({ ok: false, error: 'Создавать события может администратор' });
    }
    try {
      const event = community.addEvent(user, payload);
      radio.log(`${user.name} добавил событие «${event.title}»`, 'admin');
      broadcast();
      ack?.({ ok: true, event });
    } catch (error) {
      ack?.({ ok: false, error: error.message });
    }
  });

  socket.on('event-remove', (id, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return ack?.({ ok: false, error: 'Нет прав' });
    const ok = community.removeEvent(String(id || ''));
    if (ok) {
      radio.log(`${user.name} удалил событие`, 'admin');
      broadcast();
    }
    ack?.({ ok });
  });

  socket.on('poll-create', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) {
      return ack?.({ ok: false, error: 'Создавать голосования может администратор' });
    }
    try {
      const poll = community.createPoll(user, payload);
      radio.log(`${user.name} запустил голосование «${poll.question}»`, 'admin');
      broadcast();
      ack?.({ ok: true, poll });
    } catch (error) {
      ack?.({ ok: false, error: error.message });
    }
  });

  socket.on('poll-vote', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!user) return ack?.({ ok: false, error: 'Сначала войдите в комнату' });
    try {
      community.vote(user.id, String(payload.pollId || ''), String(payload.optionId || ''));
      broadcast();
      ack?.({ ok: true });
    } catch (error) {
      ack?.({ ok: false, error: error.message });
    }
  });

  socket.on('poll-close', (id, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return ack?.({ ok: false, error: 'Нет прав' });
    const ok = community.closePoll(String(id || ''));
    if (ok) {
      radio.log(`${user.name} закрыл голосование`, 'admin');
      broadcast();
    }
    ack?.({ ok });
  });

  socket.on('poll-remove', (id, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return ack?.({ ok: false, error: 'Нет прав' });
    const ok = community.removePoll(String(id || ''));
    if (ok) broadcast();
    ack?.({ ok });
  });

  // ------------------------------------------------------------- шалости
  // Безобидные приколы для админов: точечные эффекты участнику и пара общих.
  const PRANK_COOLDOWN_MS = 8000;
  const prankCooldown = new Map(); // targetId -> timestamp последней шалости

  socket.on('prank', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return ack?.({ ok: false, error: 'Шалить может только администратор' });

    const kind = String(payload.kind || '');
    if (!isTargetPrank(kind)) return ack?.({ ok: false, error: 'Неизвестная шалость' });

    const target = accounts.get(String(payload.targetId || ''));
    if (!target) return ack?.({ ok: false, error: 'Участник не найден' });
    if (target.id === user.id) return ack?.({ ok: false, error: 'Над собой шалить неинтересно' });
    if (rankOf(target) >= rankOf(user)) {
      return ack?.({ ok: false, error: 'Над этим участником шалить нельзя' });
    }
    if (!socketsOf(target.id).length) return ack?.({ ok: false, error: 'Участник не в сети' });

    const last = prankCooldown.get(target.id) || 0;
    if (Date.now() - last < PRANK_COOLDOWN_MS) {
      return ack?.({ ok: false, error: 'Дайте участнику выдохнуть — пара секунд' });
    }

    const text = String(payload.text || '').trim().slice(0, 120);
    if (kind === 'message' && !text) return ack?.({ ok: false, error: 'Введите текст сообщения' });

    prankCooldown.set(target.id, Date.now());
    emitToUser(target.id, 'prank', {
      id: randomUUID(),
      kind,
      text,
      at: Date.now(),
      from: { id: user.id, name: user.name, color: user.color },
    });
    radio.log(`${user.name} → ${target.name}: шалость «${TARGET_PRANKS[kind]}»`, 'admin');
    broadcast();
    ack?.({ ok: true, target: target.name, kind });
  });

  socket.on('prank-all', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return ack?.({ ok: false, error: 'Нет прав' });

    const kind = String(payload.kind || '');
    if (!isGlobalPrank(kind)) return ack?.({ ok: false, error: 'Неизвестная шалость' });

    io.emit('prank', {
      id: randomUUID(),
      kind,
      at: Date.now(),
      from: { id: user.id, name: user.name, color: user.color },
    });
    radio.log(`${user.name} устроил всем ${GLOBAL_PRANKS[kind]}`, 'admin');
    broadcast();
    ack?.({ ok: true, kind });
  });

  // ------------------------------------------------------------- админка

  socket.on('admin:claim', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!user) return ack?.({ ok: false, error: 'Сначала войдите в комнату' });
    const result = accounts.claimAccess(user.id, payload.password);
    if (!result.ok) return ack?.(result);
    radio.log(
      `${user.name} вошёл как ${ROLE_LABEL[result.user.role] || 'администратор'}`,
      'admin',
    );
    // Обновляем роль во всех открытых вкладках этого человека.
    for (const [socketId, online] of onlineUsers.entries()) {
      if (online.id === result.user.id) {
        onlineUsers.set(socketId, result.user);
        io.to(socketId).emit('you', publicUser(result.user));
      }
    }
    broadcast();
    ack?.({ ok: true, me: publicUser(result.user) });
  });

  socket.on('admin:logout', (ack) => {
    const user = userFrom(socket);
    if (!user) return ack?.({ ok: false });
    // Закреплённые в .env роли не снимаются.
    if (OWNER_CLIENT_IDS.includes(user.id) || SUPERADMIN_CLIENT_IDS.includes(user.id)) {
      return ack?.({ ok: false, error: 'Ваша роль закреплена в .env и не снимается' });
    }
    user.role = 'user';
    store.save();
    for (const [socketId, online] of onlineUsers.entries()) {
      if (online.id === user.id) {
        onlineUsers.set(socketId, user);
        io.to(socketId).emit('you', publicUser(user));
      }
    }
    broadcast();
    ack?.({ ok: true });
  });

  socket.on('admin:list', (ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return ack?.({ ok: false, error: 'Нет прав' });
    const onlineIds = new Set(onlineList().map((u) => u.id));
    const users = accounts.list().map((account) => ({
      ...publicUser(account),
      banned: Boolean(account.banned),
      online: onlineIds.has(account.id),
      lastSeenAt: account.lastSeenAt,
    }));
    ack?.({
      ok: true,
      users,
      me: publicUser(user),
      canManageRoles: isOwner(user),
      isSuper: isSuperAdmin(user),
      network: localAddresses(),
    });
  });

  socket.on('admin:set-role', (payload = {}, ack) => {
    const user = userFrom(socket);
    const result = accounts.setRole(user, String(payload.targetId || ''), payload.role);
    if (result.ok) {
      radio.log(
        `${user.name} выдал роль «${ROLE_LABEL[result.user.role]}» игроку ${result.user.name}`,
        'admin',
      );
      // Обновляем роль у подключённых сессий этого пользователя.
      for (const [socketId, online] of onlineUsers.entries()) {
        if (online.id === result.user.id) {
          onlineUsers.set(socketId, result.user);
          io.to(socketId).emit('you', publicUser(result.user));
        }
      }
      broadcast();
    }
    ack?.(result);
  });

  socket.on('admin:set-ban', (payload = {}, ack) => {
    const user = userFrom(socket);
    const result = accounts.setBanned(user, String(payload.targetId || ''), Boolean(payload.banned));
    if (result.ok) {
      radio.log(
        `${user.name} ${result.user.banned ? 'забанил' : 'разбанил'} ${result.user.name}`,
        result.user.banned ? 'remove' : 'admin',
      );
      if (result.user.banned) {
        for (const [socketId, online] of onlineUsers.entries()) {
          if (online.id === result.user.id) {
            io.to(socketId).emit('banned', 'Вас заблокировали в этой комнате');
            io.sockets.sockets.get(socketId)?.disconnect(true);
          }
        }
      }
      broadcast();
    }
    ack?.(result);
  });

  socket.on('admin:kick', (payload = {}, ack) => {
    const user = userFrom(socket);
    if (!isModerator(user)) return ack?.({ ok: false, error: 'Нет прав' });
    const targetId = String(payload.targetId || '');
    const target = accounts.get(targetId);
    if (!target) return ack?.({ ok: false, error: 'Пользователь не найден' });
    if (rankOf(target) >= rankOf(user)) {
      return ack?.({ ok: false, error: 'Этого пользователя выгнать нельзя' });
    }
    if (targetId === user.id) return ack?.({ ok: false, error: 'Себя выгнать нельзя' });
    for (const [socketId, online] of onlineUsers.entries()) {
      if (online.id === targetId) {
        io.to(socketId).emit('kicked', 'Администратор исключил вас из комнаты');
        io.sockets.sockets.get(socketId)?.disconnect(true);
      }
    }
    ack?.({ ok: true });
  });

  socket.on('disconnect', () => {
    const user = onlineUsers.get(socket.id);
    onlineUsers.delete(socket.id);
    radio.setListeners(onlineList().length);
    if (user) radio.log(`${user.name} вышел`, 'leave');
    broadcast();
  });

  socket.emit('state', statePayload(socket));
  const me = userFrom(socket);
  if (me) socket.emit('you', publicUser(me));
});

// ------------------------------------------------------------------- REST

// Проверка живости для хостинга и внешних пингеров (UptimeRobot и т.п.).
app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    uptime: Math.round(process.uptime()),
    discord: radio.discord?.status || 'off',
    listeners: onlineUsers.size,
  });
});

app.get('/api/state', (_req, res) => {
  res.json({
    ...radio.snapshot(),
    users: onlineList(),
    members: membersList(),
    community: community.snapshot(),
    portal: PORTAL,
    leaderboard: accounts.leaderboard(),
    stats: {
      ...radio.stats,
      uptime: Math.round((Date.now() - SERVER_STARTED_AT) / 1000),
      startedAt: SERVER_STARTED_AT,
    },
    serverTime: Date.now(),
  });
});

app.get('/api/network', requireModerator, (_req, res) => {
  res.json({ addresses: localAddresses(), port: PORT });
});

app.post('/api/queue', requireModerator, async (req, res) => {
  try {
    const { query, name } = req.body || {};
    const track = await resolveTrack(query);
    const item = radio.enqueue(track, {
      id: req.user.id,
      name: String(name || req.user.name || 'Discord').slice(0, 24),
      color: req.user.color,
      role: req.user.role,
    });
    accounts.addTrack(req.user.id);
    broadcast();
    res.json({ ok: true, track: item });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/skip', requireModerator, (_req, res) => {
  radio.next('skip');
  broadcast();
  res.json({ ok: true });
});

app.post('/api/pause', requireModerator, (req, res) => {
  if (req.body?.pause === false) radio.resume();
  else radio.pause();
  broadcast();
  res.json({ ok: true, paused: radio.paused });
});

app.post('/api/source', requireModerator, (req, res) => {
  try {
    radio.setSource(req.body?.source, req.user);
    broadcast();
    res.json({ ok: true, source: radio.source });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.get('/api/discord/channels', requireModerator, (_req, res) => {
  try {
    res.json(bot.listChannels());
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.get('/api/discord/invite', requireModerator, (_req, res) => {
  res.json({ url: bot.inviteUrl() });
});

app.post('/api/discord/join', requireModerator, async (req, res) => {
  try {
    const result = await bot.join(req.body?.channelId);
    broadcast();
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/discord/leave', requireModerator, (_req, res) => {
  bot.leave();
  broadcast();
  res.json({ ok: true });
});

// --------------------------------------------------------- связка Radio->бот

radio.on('play', (track) => {
  if (radio.source !== 'discord') return;
  if (!bot.connection) {
    try {
      radio.setSource('browser', { name: 'Система' });
    } catch {
      /* ignore */
    }
    broadcast();
    return;
  }
  bot.play(track);
});
radio.on('pause', () => bot.pause());
radio.on('resume', () => bot.resume());
radio.on('stop', () => bot.stop());
radio.on('change', () => persist());

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Sync Radio → http://localhost:${PORT}`);
  if (!process.env.DATA_DIR) {
    for (const address of localAddresses()) {
      console.log(`  В локальной сети → ${address}`);
    }
  }
  const publicUrl =
    process.env.PUBLIC_URL ||
    process.env.RENDER_EXTERNAL_URL ||
    (process.env.RAILWAY_PUBLIC_DOMAIN ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}` : '');
  if (publicUrl) console.log(`  Публичный адрес → ${publicUrl}`);
  console.log('');
  if (!ADMIN_PASSWORD) {
    console.warn('  ⚠ ADMIN_PASSWORD не задан — админ-панель недоступна.');
    console.warn('    Добавьте ADMIN_PASSWORD=... в .env (или переменные окружения) и перезапустите.\n');
  } else {
    console.log('  Вход владельца: кнопка «Админ» на сайте, пароль из ADMIN_PASSWORD\n');
  }
  if (ROOM_PASSWORD) console.log('  Комната защищена паролем (ROOM_PASSWORD)\n');
});

bot.start().catch((error) => console.error('[discord] старт:', error.message));

// Корректное завершение: хостинг присылает SIGTERM при перезапуске/остановке.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n  [${signal}] сохраняю состояние и выхожу…`);
  try {
    store.saveNow();
  } catch {
    /* ignore */
  }
  try {
    bot.leave();
  } catch {
    /* ignore */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
