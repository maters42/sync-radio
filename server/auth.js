import { timingSafeEqual } from 'node:crypto';

/** Вес ролей: чем больше, тем больше прав. */
export const ROLE_WEIGHT = { user: 1, admin: 2, owner: 3 };

export const ROLE_LABEL = {
  owner: 'Владелец',
  admin: 'Админ',
  user: 'Слушатель',
};

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/**
 * Аккаунты комнаты. Личность привязана к clientId — случайному UUID,
 * который браузер хранит в localStorage. Поэтому роли нельзя «подделать»,
 * просто поменяв имя.
 */
export class Accounts {
  constructor(store, { adminPassword = '' } = {}) {
    this.store = store;
    this.adminPassword = String(adminPassword || '');
    if (!this.store.data.users) this.store.data.users = {};
  }

  get users() {
    return this.store.data.users;
  }

  get(clientId) {
    return this.users[clientId] || null;
  }

  isModerator(user) {
    return (ROLE_WEIGHT[user?.role] || 0) >= ROLE_WEIGHT.admin;
  }

  isOwner(user) {
    return user?.role === 'owner';
  }

  /** Регистрирует или обновляет пользователя. */
  touch(clientId, name, color) {
    const existing = this.users[clientId];
    if (existing) {
      if (existing.banned) return { user: existing, banned: true };
      if (name) existing.name = name;
      if (color) existing.color = color;
      existing.lastSeenAt = Date.now();
      this.store.save();
      return { user: existing, banned: false };
    }

    const user = {
      id: clientId,
      name: name || 'Гость',
      color: color || '#8b5cf6',
      role: 'user',
      banned: false,
      tracksAdded: 0,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
    };
    this.users[clientId] = user;
    this.store.save();
    return { user, banned: false };
  }

  /** Повышение до владельца по паролю из .env. */
  claimOwner(clientId, password) {
    if (!this.adminPassword) {
      return { ok: false, error: 'ADMIN_PASSWORD не задан в .env — вход владельца отключён' };
    }
    if (!safeEqual(password || '', this.adminPassword)) {
      return { ok: false, error: 'Неверный пароль администратора' };
    }
    const user = this.users[clientId];
    if (!user) return { ok: false, error: 'Сначала войдите в комнату' };
    user.role = 'owner';
    this.store.save();
    return { ok: true, user };
  }

  /**
   * Выдать/снять роль. Только владелец.
   * Роль owner выдаётся исключительно паролем, вручную — нельзя.
   */
  setRole(actor, targetId, role) {
    if (!this.isOwner(actor)) return { ok: false, error: 'Только владелец может менять роли' };
    if (role !== 'admin' && role !== 'user') {
      return { ok: false, error: 'Можно выдать только «админ» или «слушатель»' };
    }
    if (targetId === actor.id) {
      return { ok: false, error: 'Нельзя менять собственную роль' };
    }
    const target = this.users[targetId];
    if (!target) return { ok: false, error: 'Пользователь не найден' };
    if (target.role === 'owner') return { ok: false, error: 'Нельзя менять роль владельца' };
    target.role = role;
    this.store.save();
    return { ok: true, user: target };
  }

  setBanned(actor, targetId, banned) {
    if (!this.isModerator(actor)) return { ok: false, error: 'Нет прав' };
    if (targetId === actor.id) return { ok: false, error: 'Нельзя забанить себя' };
    const target = this.users[targetId];
    if (!target) return { ok: false, error: 'Пользователь не найден' };
    if (target.role === 'owner') return { ok: false, error: 'Владельца забанить нельзя' };
    if (target.role === 'admin' && !this.isOwner(actor)) {
      return { ok: false, error: 'Банить админов может только владелец' };
    }
    target.banned = Boolean(banned);
    this.store.save();
    return { ok: true, user: target };
  }

  /** Список всех известных аккаунтов, свежие — первыми. */
  list() {
    return Object.values(this.users).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  }

  /** Засчитать пользователю добавленный трек (для топа DJ). */
  addTrack(clientId) {
    const user = this.users[clientId];
    if (!user) return;
    user.tracksAdded = (user.tracksAdded || 0) + 1;
    this.store.save();
  }

  /** Топ DJ по числу добавленных треков. */
  leaderboard(limit = 8) {
    return Object.values(this.users)
      .filter((user) => (user.tracksAdded || 0) > 0)
      .sort((a, b) => (b.tracksAdded || 0) - (a.tracksAdded || 0))
      .slice(0, limit)
      .map((user) => ({
        id: user.id,
        name: user.name,
        color: user.color,
        role: user.role,
        tracksAdded: user.tracksAdded || 0,
      }));
  }
}
