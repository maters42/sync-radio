/* Sync Radio — клиент. Общая очередь, синхронизированный YouTube-плеер. */

const COLORS = [
  '#8b5cf6',
  '#22d3ee',
  '#f472b6',
  '#34d399',
  '#fbbf24',
  '#60a5fa',
  '#fb7185',
  '#a3e635',
];

const STORAGE_KEY = 'sync-radio-profile';
const CLIENT_KEY = 'sync-radio-client';

const $ = (id) => document.getElementById(id);

const state = {
  socket: null,
  profile: { name: '', color: COLORS[0] },
  clientId: '',
  me: null,
  server: null,
  clockOffset: 0,
  player: null,
  playerReady: false,
  loadedVideoId: null,
  muted: true,
  seeking: false,
  joining: false,
  lastSource: null,
  reportedDuration: null,
  adminUsers: [],
  adminCanManage: false,
  adminNetwork: [],
};

// ------------------------------------------------------------------ профиль

function ensureClientId() {
  let id = '';
  try {
    id = localStorage.getItem(CLIENT_KEY) || '';
  } catch {
    /* ignore */
  }
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(id)) {
    const bytes = new Uint8Array(18);
    crypto.getRandomValues(bytes);
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    try {
      localStorage.setItem(CLIENT_KEY, id);
    } catch {
      /* ignore */
    }
  }
  return id;
}

// ------------------------------------------------------------------ профиль

function loadProfile() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (saved?.name) state.profile = { name: saved.name, color: saved.color || COLORS[0] };
  } catch {
    /* ignore */
  }
}

function saveProfile() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state.profile));
}

function initials(name) {
  return (name || '?').trim().charAt(0).toUpperCase();
}

// --------------------------------------------------------------------- UI

let toastTimer = null;

function toast(message, kind = 'ok') {
  const el = $('toast');
  el.textContent = message;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

function formatTime(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return `${m}:${String(rest).padStart(2, '0')}`;
}

function relativeTime(ts) {
  const diff = Math.round((Date.now() - ts) / 1000);
  if (diff < 10) return 'только что';
  if (diff < 60) return `${diff} с назад`;
  if (diff < 3600) return `${Math.floor(diff / 60)} мин назад`;
  return `${Math.floor(diff / 3600)} ч назад`;
}

// ------------------------------------------------------------- join screen

function renderColors() {
  const row = $('color-row');
  row.innerHTML = '';
  for (const color of COLORS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `swatch${color === state.profile.color ? ' active' : ''}`;
    button.style.background = color;
    button.addEventListener('click', () => {
      state.profile.color = color;
      renderColors();
    });
    row.appendChild(button);
  }
}

function showJoinError(message) {
  const el = $('join-error');
  el.textContent = message;
  el.hidden = !message;
}

async function onJoin(event) {
  event.preventDefault();
  if (state.joining) return;

  const name = $('name-input').value.trim();
  if (!name) {
    showJoinError('Введите имя');
    return;
  }

  state.profile.name = name.slice(0, 24);
  saveProfile();

  const password = $('password-input').value;
  state.joining = true;
  showJoinError('');

  connect(password);
}

// --------------------------------------------------------------- socket.io

function connect(password = '') {
  if (state.socket) state.socket.disconnect();

  const socket = io({
    auth: { password, clientId: state.clientId },
    reconnectionDelay: 800,
    reconnectionDelayMax: 5000,
  });
  state.socket = socket;

  socket.on('connect', () => {
    $('password-field').hidden = true;
    socket.emit('hello', state.profile);
    $('join-screen').hidden = true;
    $('app').hidden = false;
    state.joining = false;
    renderMe();
  });

  socket.on('connect_error', (error) => {
    state.joining = false;
    if (String(error.message).includes('пароль')) {
      $('password-field').hidden = false;
      $('password-input').focus();
      showJoinError('Неверный пароль комнаты');
    } else {
      showJoinError(error.message || 'Не удалось подключиться к серверу');
    }
    $('app').hidden = true;
    $('join-screen').hidden = false;
  });

  socket.on('disconnect', () => {
    if (!$('app').hidden) toast('Соединение потеряно, переподключаемся…', 'err');
  });

  socket.on('state', (data) => {
    state.server = data;
    state.clockOffset = data.serverTime - Date.now();
    render();
    syncPlayer();
  });

  socket.on('you', (me) => {
    state.me = me;
    renderMe();
    if (me && isModerator()) loadAdminData();
  });

  socket.on('banned', (message) => {
    state.socket?.disconnect();
    $('app').hidden = true;
    $('join-screen').hidden = false;
    showJoinError(message || 'Вы заблокированы в этой комнате');
  });

  socket.on('kicked', (message) => {
    state.socket?.disconnect();
    $('app').hidden = true;
    $('join-screen').hidden = false;
    showJoinError(message || 'Вас исключили из комнаты');
  });

  socket.on('error-message', (message) => toast(message, 'err'));
}

/** Роль текущего пользователя. */
function myRole() {
  return state.me?.role || 'user';
}

function isModerator() {
  return myRole() === 'owner' || myRole() === 'admin';
}

function isOwner() {
  return myRole() === 'owner';
}

// ---------------------------------------------------------------- rendering

function roleBadge(role, label) {
  if (!role || role === 'user') return null;
  const badge = document.createElement('span');
  badge.className = `role-badge ${role}`;
  badge.textContent = role === 'owner' ? '👑 Владелец' : '🛡 Админ';
  badge.title = label || '';
  return badge;
}

function renderMe() {
  const me = $('me-badge');
  me.innerHTML = '';
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.style.background = state.profile.color;
  avatar.textContent = initials(state.profile.name);
  const label = document.createElement('span');
  label.textContent = state.profile.name;
  me.append(avatar, label);

  const badge = roleBadge(myRole());
  if (badge) me.appendChild(badge);

  const adminButton = $('btn-admin');
  if (isModerator()) {
    adminButton.textContent = isOwner() ? '👑 Админ-панель' : '🛡 Админ-панель';
    adminButton.classList.add('active');
  } else {
    adminButton.textContent = '🔑 Админ';
    adminButton.classList.remove('active');
  }

  // Кнопки, доступные только модераторам.
  $('btn-pause').disabled = !isModerator();
  $('btn-pause').title = isModerator()
    ? 'Пауза / продолжить'
    : 'Ставить на паузу может только администратор';
  $('btn-clear').hidden = !isModerator() || !(state.server?.queue || []).length;
}

function render() {
  const data = state.server;
  if (!data) return;

  const users = data.users || [];
  $('listeners-badge').textContent = `${users.length} ${plural(users.length, 'слушатель', 'слушателя', 'слушателей')}`;

  renderDiscordBadge(data);
  renderNowPlaying(data);
  renderQueue(data);
  renderActivity(data);
  renderSource(data);
  renderDiscordPanel(data);
}

function plural(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function renderDiscordBadge(data) {
  const badge = $('discord-badge');
  const d = data.discord || {};
  badge.classList.remove('connected', 'error');
  if (d.status === 'connected') {
    badge.textContent = `Discord: ${d.channel || 'канал'}`;
    badge.classList.add('connected');
  } else if (d.status === 'error') {
    badge.textContent = 'Discord: ошибка';
    badge.classList.add('error');
  } else if (d.status === 'ready') {
    badge.textContent = 'Discord: бот онлайн';
  } else if (d.status === 'starting') {
    badge.textContent = 'Discord: подключение…';
  } else {
    badge.textContent = 'Discord: не подключён';
  }
}

function currentPosition(data) {
  if (!data.current) return 0;
  if (data.paused) return data.position || 0;
  const elapsed = Math.max(0, (Date.now() - data.startedAt) / 1000);
  const duration = data.current.duration || 0;
  const pos = elapsed;
  return duration ? Math.min(pos, duration) : pos;
}

function renderNowPlaying(data) {
  const track = data.current;
  const cover = $('cover');
  const placeholder = $('player-placeholder');

  if (!track) {
    $('np-title').textContent = 'Ничего не играет';
    $('np-artist').textContent = 'Добавьте ссылку на YouTube';
    $('np-meta').textContent = '';
    $('time-current').textContent = '0:00';
    $('time-total').textContent = '0:00';
    $('progress').style.width = '0%';
    cover.hidden = true;
    placeholder.classList.remove('hidden');
    $('btn-pause').textContent = '⏸';
    return;
  }

  placeholder.classList.add('hidden');
  cover.hidden = false;
  cover.src = track.thumbnail;
  $('np-title').textContent = track.title;
  $('np-artist').textContent = track.artist;
  const votes = track.votes?.length || 0;
  $('np-meta').textContent = `Добавил ${track.addedBy?.name || 'кто-то'}${
    votes ? ` · пропуск: ${votes}` : ''
  }`;
  $('time-total').textContent = track.duration ? formatTime(track.duration) : '—';
  $('btn-pause').textContent = data.paused ? '▶' : '⏸';
}

function renderQueue(data) {
  const list = $('queue');
  const queue = data.queue || [];
  $('queue-count').textContent = String(queue.length);
  $('queue-empty').hidden = queue.length > 0;
  $('btn-clear').hidden = !isModerator() || queue.length === 0;

  const canModerate = isModerator();

  list.innerHTML = '';
  queue.forEach((track, index) => {
    const item = document.createElement('li');
    item.className = `queue-item${track.priority ? ' priority' : ''}`;

    const img = document.createElement('img');
    img.src = track.thumbnail;
    img.alt = '';
    img.loading = 'lazy';

    const info = document.createElement('div');
    info.className = 'q-info';
    const title = document.createElement('div');
    title.className = 'q-title';
    title.textContent = `${index + 1}. ${track.title}`;
    const sub = document.createElement('div');
    sub.className = 'q-sub';
    sub.textContent = `${track.artist} · ${track.duration ? formatTime(track.duration) : '—'} · ${track.addedBy?.name || '?'}`;
    info.append(title, sub);

    const actions = document.createElement('div');
    actions.className = 'q-actions';

    const own = track.addedBy?.id && track.addedBy.id === state.me?.id;

    if (canModerate || own) {
      const play = document.createElement('button');
      play.className = 'q-btn';
      play.title = 'Играть следующим';
      play.textContent = '⤴';
      play.addEventListener('click', () => state.socket.emit('play-now', track.id));
      actions.appendChild(play);

      const remove = document.createElement('button');
      remove.className = 'q-btn danger';
      remove.title = 'Убрать из очереди';
      remove.textContent = '✕';
      remove.addEventListener('click', () => state.socket.emit('remove-track', track.id));
      actions.appendChild(remove);
    }

    item.append(img, info, actions);
    list.appendChild(item);
  });
}

function renderActivity(data) {
  const list = $('activity');
  const items = data.activity || [];
  list.innerHTML = '';
  items.slice(0, 25).forEach((entry) => {
    const li = document.createElement('li');
    const dot = document.createElement('span');
    dot.className = `dot ${entry.kind || ''}`;
    const text = document.createElement('span');
    text.textContent = entry.text;
    const time = document.createElement('time');
    time.textContent = relativeTime(entry.at);
    li.append(dot, text, time);
    list.appendChild(li);
  });
}

function renderSource(data) {
  const buttons = $('source-switch').querySelectorAll('button');
  const discordConnected = data.discord?.status === 'connected';
  const canSwitch = isModerator();
  buttons.forEach((button) => {
    button.classList.toggle('active', button.dataset.source === data.source);
    button.disabled =
      !canSwitch || (button.dataset.source === 'discord' && !discordConnected);
    button.title = canSwitch
      ? ''
      : 'Переключать источник звука может только администратор';
  });
  $('btn-unmute').hidden = !state.muted;
}

function renderDiscordPanel(data) {
  const panel = $('discord-panel');
  const d = data.discord || {};
  panel.innerHTML = '';

  const row = document.createElement('div');
  row.className = 'status-row';
  const dot = document.createElement('span');
  dot.className = 'status-dot';
  if (d.status === 'connected') dot.classList.add('ok');
  else if (d.status === 'error') dot.classList.add('err');
  else if (d.status === 'starting' || d.status === 'ready') dot.classList.add('warn');
  const label = document.createElement('span');
  label.textContent =
    d.status === 'connected'
      ? `${d.botName || 'Бот'} в «${d.channel}» (${d.guild})`
      : d.status === 'ready'
        ? `Бот ${d.botName || ''} онлайн, ждёт голосовой канал`
        : d.status === 'starting'
          ? 'Подключение к Discord…'
          : d.status === 'error'
            ? d.error || 'Ошибка подключения'
            : 'Бот не настроен';
  row.append(dot, label);
  panel.appendChild(row);

  // Управлять ботом (вход в канал, приглашение) может только администратор.
  if (!isModerator()) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Управление ботом доступно администраторам комнаты.';
    panel.appendChild(hint);
    return;
  }

  if (d.status === 'connected') {
    const actions = document.createElement('div');
    actions.className = 'discord-actions';
    const leave = document.createElement('button');
    leave.className = 'btn ghost';
    leave.textContent = 'Выйти из канала';
    leave.addEventListener('click', () => discordAction('/api/discord/leave', {}));
    actions.appendChild(leave);
    panel.appendChild(actions);
  } else if (d.status === 'ready') {
    const select = document.createElement('select');
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = 'Выберите голосовой канал…';
    select.appendChild(placeholder);

    const joinButton = document.createElement('button');
    joinButton.className = 'btn primary';
    joinButton.textContent = 'Войти в канал';
    joinButton.disabled = true;

    apiGet('/api/discord/channels')
      .then((json) => {
        const guilds = json.guilds || [];
        let count = 0;
        for (const guild of guilds) {
          for (const channel of guild.channels) {
            const option = document.createElement('option');
            option.value = channel.id;
            option.textContent = `${guild.name} · ${channel.name}`;
            select.appendChild(option);
            count += 1;
          }
        }
        if (count === 0) {
          placeholder.textContent = guilds.length
            ? 'На сервере нет голосовых каналов'
            : 'Бот не состоит ни на одном сервере';
        }
      })
      .catch((error) => {
        placeholder.textContent = `Не удалось загрузить каналы: ${error.message}`;
      });

    select.addEventListener('change', () => {
      joinButton.disabled = !select.value;
    });
    joinButton.addEventListener('click', () =>
      discordAction('/api/discord/join', { channelId: select.value }),
    );

    const actions = document.createElement('div');
    actions.className = 'discord-actions';
    actions.appendChild(joinButton);
    panel.append(select, actions);
  } else if (d.status === 'off' || d.status === 'error') {
    if (d.invite) {
      const link = document.createElement('a');
      link.className = 'btn primary';
      link.href = d.invite;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = 'Пригласить бота на сервер';
      link.style.textAlign = 'center';
      panel.appendChild(link);
    }
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.innerHTML =
      'Добавьте в <code>.env</code> токен бота и перезапустите сервер:<br />' +
      '<code>DISCORD_TOKEN=...</code><br /><code>VOICE_CHANNEL_ID=...</code>';
    panel.appendChild(hint);
  }
}

// ------------------------------------------------------------------- плеер

function createPlayer() {
  if (state.player || !window.YT?.Player) return;
  state.player = new YT.Player('player', {
    height: '100%',
    width: '100%',
    videoId: '',
    playerVars: {
      autoplay: 0,
      controls: 1,
      modestbranding: 1,
      rel: 0,
      playsinline: 1,
      origin: window.location.origin,
    },
    events: {
      onReady: () => {
        state.playerReady = true;
        state.player.mute();
        state.player.setVolume(80);
        syncPlayer(true);
      },
      onStateChange: onPlayerStateChange,
      onError: (event) => {
        const messages = {
          2: 'Некорректный ID видео',
          5: 'Это видео нельзя воспроизвести в плеере',
          100: 'Видео не найдено или удалено',
          101: 'Автор запретил встраивание',
          150: 'Автор запретил встраивание',
        };
        toast(messages[event.data] || 'Ошибка плеера YouTube', 'err');
        if (state.server?.current) {
          state.socket?.emit('track-ended', { videoId: state.server.current.videoId });
        }
      },
    },
  });
}

function onPlayerStateChange(event) {
  const YT = window.YT;
  if (event.data === YT.PlayerState.ENDED) {
    state.socket?.emit('track-ended', { videoId: state.loadedVideoId });
  }
}

function serverPosition(data) {
  if (!data.current) return 0;
  if (data.paused) return data.position || 0;
  const elapsed = Math.max(0, (Date.now() - data.startedAt) / 1000);
  const duration = data.current.duration || 0;
  return duration ? Math.min(elapsed, duration) : elapsed;
}

function syncPlayer(force = false) {
  const data = state.server;
  const player = state.player;
  if (!data || !player || !state.playerReady) return;

  const target = serverPosition(data);
  const sourceChanged = state.lastSource !== data.source;
  const prevSource = state.lastSource;
  state.lastSource = data.source;

  if (data.source !== 'browser') {
    // Звук идёт из Discord — локальный плеер молчит, но позицию держим рядом.
    if (!state.muted) {
      player.mute();
      state.muted = true;
      renderSource(data);
    }
    return;
  }

  if (!data.current) {
    if (state.loadedVideoId) {
      player.stopVideo();
      state.loadedVideoId = null;
    }
    return;
  }

  const track = data.current;

  if (state.loadedVideoId !== track.videoId) {
    state.loadedVideoId = track.videoId;
    player.loadVideoById({ videoId: track.videoId, startSeconds: target });
    if (state.muted) player.mute();
    if (data.paused) setTimeout(() => player.pauseVideo(), 400);
    return;
  }

  // Вернулись из Discord — звук должен снова идти из браузера.
  if (sourceChanged && prevSource === 'discord') {
    if (!state.muted) player.unMute();
    player.seekTo(target, true);
    if (!data.paused) player.playVideo();
    return;
  }

  const local = player.getCurrentTime() || 0;
  const drift = Math.abs(local - target);

  if (force || drift > 2.5) {
    if (drift > 2.5) player.seekTo(target, true);
  }

  const playerState = player.getPlayerState?.();
  const YT = window.YT;
  if (data.paused && playerState === YT.PlayerState.PLAYING) player.pauseVideo();
  if (!data.paused && playerState !== YT.PlayerState.PLAYING && playerState !== YT.PlayerState.BUFFERING) {
    player.playVideo();
  }
}

// --------------------------------------------------------- локальный таймер

function tick() {
  const data = state.server;
  if (!data || !data.current) return;
  const pos = serverPosition(data);
  const duration = data.current.duration || 0;
  $('time-current').textContent = formatTime(pos);

  // Если сервер не знает длительность — узнаём её у плеера и делимся со всеми.
  if (!duration && state.playerReady && state.player?.getDuration) {
    const known = Math.round(state.player.getDuration() || 0);
    if (known > 0 && state.reportedDuration !== data.current.videoId) {
      state.reportedDuration = data.current.videoId;
      state.socket?.emit('track-duration', {
        videoId: data.current.videoId,
        duration: known,
      });
    }
  }

  if (duration) {
    $('time-total').textContent = formatTime(duration);
    $('progress').style.width = `${Math.min(100, (pos / duration) * 100)}%`;
  } else {
    $('progress').style.width = '0%';
  }
  if (data.source === 'browser' && !data.paused) {
    const player = state.player;
    if (player && state.playerReady) {
      const local = player.getCurrentTime?.() || 0;
      if (Math.abs(local - pos) > 2.5 && !state.seeking) {
        state.seeking = true;
        player.seekTo(pos, true);
        setTimeout(() => {
          state.seeking = false;
        }, 1200);
      }
    }
  }
}

// ------------------------------------------------------------------ действия

async function addTrack(query) {
  if (!query || !state.socket) return;
  const button = $('add-button');
  const input = $('add-input');
  button.disabled = true;
  const original = button.textContent;
  button.textContent = 'Ищу…';

  state.socket.emit('add-track', { query }, (result) => {
    button.disabled = false;
    button.textContent = original;
    if (result?.ok) {
      input.value = '';
      toast(`Добавлено: ${result.track.title}`, 'ok');
    } else {
      toast(result?.error || 'Не удалось добавить трек', 'err');
    }
  });
}

async function apiPost(url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-client-id': state.clientId,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `Ошибка ${res.status}`);
  }
  return json;
}

async function apiGet(url) {
  const res = await fetch(url, {
    headers: { 'x-client-id': state.clientId },
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    throw new Error(json.error || `Ошибка ${res.status}`);
  }
  return json;
}

async function discordAction(url, body) {
  try {
    await apiPost(url, body);
    toast('Готово', 'ok');
  } catch (error) {
    toast(error.message, 'err');
  }
}

function unmute() {
  const player = state.player;
  if (!player || !state.playerReady) {
    toast('Плеер ещё загружается…', 'err');
    return;
  }
  player.unMute();
  player.setVolume(80);
  state.muted = false;
  const data = state.server;
  if (data?.source === 'browser' && data.current && !data.paused) player.playVideo();
  renderSource(data || {});
  toast('Звук включён', 'ok');
}

// -------------------------------------------------------------- админ-панель

function openAdmin() {
  if (!state.socket?.connected) {
    toast('Сначала войдите в комнату', 'err');
    return;
  }
  $('admin-modal').hidden = false;
  if (isModerator()) {
    $('admin-login').hidden = true;
    $('admin-content').hidden = false;
    loadAdminData();
  } else {
    $('admin-login').hidden = false;
    $('admin-content').hidden = true;
    $('admin-login-error').hidden = true;
    $('admin-password').value = '';
    setTimeout(() => $('admin-password').focus(), 50);
  }
}

function closeAdmin() {
  $('admin-modal').hidden = true;
  $('admin-password').value = '';
  $('admin-login-error').hidden = true;
}

function loadAdminData() {
  if (!isModerator() || !state.socket) return;
  state.socket.emit('admin:list', (result) => {
    if (!result?.ok) return;
    state.adminUsers = result.users || [];
    state.adminCanManage = Boolean(result.canManageRoles);
    state.adminNetwork = result.network || [];
    renderAdmin(result.me);
  });
}

function renderAdmin(me) {
  const who = $('admin-who');
  who.innerHTML = '';
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.style.background = state.profile.color;
  avatar.textContent = initials(state.profile.name);
  const text = document.createElement('span');
  text.textContent = isOwner()
    ? 'Вы вошли как владелец — можете выдавать админку и модерировать.'
    : 'Вы админ — можете модерировать очередь. Роли выдаёт владелец.';
  who.append(avatar, text);

  const badge = roleBadge(myRole());
  if (badge) who.appendChild(badge);

  renderAdminUsers();
  renderAdminLinks();
}

function renderAdminUsers() {
  const list = $('admin-users');
  list.innerHTML = '';
  $('admin-users-count').textContent = String(state.adminUsers.length);

  for (const user of state.adminUsers) {
    const li = document.createElement('li');
    li.className = `admin-user${user.banned ? ' banned' : ''}`;

    const dot = document.createElement('span');
    dot.className = `online-dot${user.online ? ' on' : ''}`;
    dot.title = user.online ? 'В сети' : 'Не в сети';

    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.style.background = user.color || '#8b5cf6';
    avatar.textContent = initials(user.name);

    const nameWrap = document.createElement('div');
    nameWrap.className = 'u-name';
    const nameText = document.createElement('span');
    nameText.textContent = user.name;
    nameWrap.appendChild(nameText);
    const badge = roleBadge(user.role);
    if (badge) nameWrap.appendChild(badge);
    if (user.banned) {
      const banned = document.createElement('span');
      banned.className = 'role-badge';
      banned.style.background = 'rgba(251,113,133,0.18)';
      banned.style.color = '#fda4af';
      banned.textContent = 'Бан';
      nameWrap.appendChild(banned);
    }

    const actions = document.createElement('div');
    actions.className = 'u-actions';
    const isSelf = user.id === state.me?.id;
    const isOwnerTarget = user.role === 'owner';

    if (state.adminCanManage && !isSelf && !isOwnerTarget) {
      if (user.role === 'admin') {
        actions.appendChild(
          miniButton('Снять админа', 'danger', () => adminSetRole(user.id, 'user')),
        );
      } else {
        actions.appendChild(
          miniButton('Дать админку', 'good', () => adminSetRole(user.id, 'admin')),
        );
      }
    }

    if (isModerator() && !isSelf && !isOwnerTarget) {
      const canBan = !(user.role === 'admin' && !isOwner());
      if (canBan) {
        actions.appendChild(
          user.banned
            ? miniButton('Разбанить', '', () => adminSetBan(user.id, false))
            : miniButton('Бан', 'danger', () => adminSetBan(user.id, true)),
        );
      }
      if (user.online) {
        actions.appendChild(miniButton('Выгнать', '', () => adminKick(user.id)));
      }
    }

    li.append(dot, avatar, nameWrap, actions);
    list.appendChild(li);
  }
}

function miniButton(label, kind, onClick) {
  const button = document.createElement('button');
  button.className = `mini-btn ${kind}`.trim();
  button.textContent = label;
  button.addEventListener('click', onClick);
  return button;
}

function renderAdminLinks() {
  const box = $('admin-links');
  box.innerHTML = '';
  const links = [
    ...state.adminNetwork.map((url) => ({ label: 'Локальная сеть', url })),
  ];
  if (!links.length) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'Локальные адреса не определены.';
    box.appendChild(hint);
    return;
  }
  for (const { label, url } of links) {
    const row = document.createElement('div');
    row.className = 'admin-link-row';
    const tag = document.createElement('span');
    tag.className = 'muted';
    tag.textContent = label;
    tag.style.minWidth = '110px';
    const code = document.createElement('code');
    code.textContent = url;
    const copy = miniButton('Копировать', '', async () => {
      try {
        await navigator.clipboard.writeText(url);
        toast('Ссылка скопирована', 'ok');
      } catch {
        toast('Не удалось скопировать', 'err');
      }
    });
    row.append(tag, code, copy);
    box.appendChild(row);
  }
}

function adminSetRole(targetId, role) {
  state.socket?.emit('admin:set-role', { targetId, role }, (result) => {
    if (!result?.ok) return toast(result?.error || 'Не удалось изменить роль', 'err');
    toast(
      role === 'admin'
        ? `${result.user.name} теперь администратор`
        : `У ${result.user.name} снята админка`,
      'ok',
    );
    loadAdminData();
  });
}

function adminSetBan(targetId, banned) {
  state.socket?.emit('admin:set-ban', { targetId, banned }, (result) => {
    if (!result?.ok) return toast(result?.error || 'Не удалось изменить бан', 'err');
    toast(banned ? `${result.user.name} забанен` : `${result.user.name} разбанен`, 'ok');
    loadAdminData();
  });
}

function adminKick(targetId) {
  state.socket?.emit('admin:kick', { targetId }, (result) => {
    if (!result?.ok) return toast(result?.error || 'Не удалось выгнать', 'err');
    toast('Пользователь исключён', 'ok');
    loadAdminData();
  });
}

function claimOwner(event) {
  event.preventDefault();
  const password = $('admin-password').value;
  const error = $('admin-login-error');
  if (!password) {
    error.textContent = 'Введите пароль';
    error.hidden = false;
    return;
  }
  if (!state.socket?.connected) {
    error.textContent = 'Нет соединения с сервером — обновите страницу';
    error.hidden = false;
    return;
  }

  const submit = $('admin-login-form').querySelector('button[type="submit"]');
  submit.disabled = true;
  submit.textContent = 'Проверяю…';

  const done = (result) => {
    submit.disabled = false;
    submit.textContent = 'Войти';
    if (!result?.ok) {
      error.textContent = result?.error || 'Неверный пароль';
      error.hidden = false;
      return;
    }
    error.hidden = true;
    $('admin-password').value = '';
    $('admin-login').hidden = true;
    $('admin-content').hidden = false;
    if (result.me) {
      state.me = result.me;
      renderMe();
    }
    toast('Добро пожаловать, владелец', 'ok');
    loadAdminData();
  };

  // Если сервер не ответил за 8 секунд — снимаем блокировку кнопки.
  const timer = setTimeout(() => {
    submit.disabled = false;
    submit.textContent = 'Войти';
    error.textContent = 'Сервер не отвечает. Попробуйте ещё раз.';
    error.hidden = false;
  }, 8000);

  state.socket.emit('admin:claim', { password }, (result) => {
    clearTimeout(timer);
    done(result);
  });
}

// -------------------------------------------------------------------- init

function bindEvents() {
  $('join-form').addEventListener('submit', onJoin);

  $('add-form').addEventListener('submit', (event) => {
    event.preventDefault();
    addTrack($('add-input').value.trim());
  });

  $('chips').addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (chip) addTrack(chip.dataset.example);
  });

  $('btn-pause').addEventListener('click', () => {
    state.socket?.emit('toggle-pause');
  });

  $('btn-skip').addEventListener('click', () => {
    state.socket?.emit('skip');
  });

  $('btn-sync').addEventListener('click', () => {
    if (state.player && state.loadedVideoId) {
      const target = serverPosition(state.server || {});
      state.player.seekTo(target, true);
      toast('Позиция выровнена', 'ok');
    }
  });

  $('btn-unmute').addEventListener('click', unmute);

  $('btn-clear').addEventListener('click', () => {
    if (confirm('Очистить очередь?')) state.socket?.emit('clear-queue');
  });

  $('source-switch').addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    state.socket?.emit('set-source', button.dataset.source);
  });

  // ---- админ-панель
  $('btn-admin').addEventListener('click', openAdmin);
  $('admin-close').addEventListener('click', closeAdmin);
  $('admin-login-form').addEventListener('submit', claimOwner);

  $('admin-modal').addEventListener('click', (event) => {
    if (event.target === $('admin-modal')) closeAdmin();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !$('admin-modal').hidden) closeAdmin();
  });

  $('admin-skip').addEventListener('click', () => {
    state.socket?.emit('skip');
    toast('Трек пропущен', 'ok');
    setTimeout(loadAdminData, 400);
  });

  $('admin-pause').addEventListener('click', () => {
    state.socket?.emit('toggle-pause');
    setTimeout(loadAdminData, 300);
  });

  $('admin-clear').addEventListener('click', () => {
    if (confirm('Очистить всю очередь?')) {
      state.socket?.emit('clear-queue');
      setTimeout(loadAdminData, 400);
    }
  });

  window.addEventListener('beforeunload', () => state.socket?.disconnect());
}

function init() {
  state.clientId = ensureClientId();
  loadProfile();
  $('name-input').value = state.profile.name;
  renderColors();
  bindEvents();

  window.onYouTubeIframeAPIReady = () => {
    createPlayer();
  };

  if (window.YT?.Player) createPlayer();

  setInterval(tick, 500);
  setInterval(() => {
    if (state.server) renderActivity(state.server);
  }, 20000);
}

init();
