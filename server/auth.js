import { timingSafeEqual } from 'node:crypto';

/** Вес ролей: чем больше, тем больше прав. */
export const ROLE_WEIGHT = { user: 1, admin: 2, owner: 3, superadmin: 4 };

export const ROLE_LABEL = {
  superadmin: 'Главный админ',
  owner: 'Владелец',
  admin: 'Админ',
  user: 'Слушатель',
};

export function rankOf(user) {
  return ROLE_WEIGHT[user?.role] || 0;
}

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
  constructor(store, { adminPassword = '', superPassword = '', ownerIds = [], superIds = [] } = {}) {
    this.store = store;
    this.adminPassword = String(adminPassword || '');
    this.superPassword = String(superPassword || '');
    // Клиенты, которым роль выдаётся всегда — даже если state.json потеряется
    // (например, на хостинге с эфемерным диском).
    this.ownerIds = new Set((ownerIds || []).filter(Boolean));
    this.superIds = new Set((superIds || []).filter(Boolean));
    if (!this.store.data.users) this.store.data.users = {};
  }

  get users() {
    return this.store.data.users;
  }

  get(clientId) {
    return this.users[clientId] || null;
  }

  isModerator(user) {
    return rankOf(user) >= ROLE_WEIGHT.admin;
  }

  /** Владелец и главный админ. */
  isOwner(user) {
    return rankOf(user) >= ROLE_WEIGHT.owner;
  }

  isSuperAdmin(user) {
    return user?.role === 'superadmin';
  }

  /**
   * Закрепление ролей из .env: клиент из SUPERADMIN_CLIENT_IDS всегда
   * получает «главного админа», из OWNER_CLIENT_IDS — владельца.
   * Понизить такую роль нельзя (setRole это учитывает).
   */
  applyEnvRole(clientId) {
    const user = this.users[clientId];
    if (!user) return null;
    const target = this.superIds.has(clientId)
      ? 'superadmin'
      : this.ownerIds.has(clientId)
        ? 'owner'
        : null;
    if (!target) return null;
    if (user.role === target) return user;
    user.role = target;
    this.store.save();
    return user;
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

  /** Повышение по паролю из .env: главный админ или владелец. */
  claimAccess(clientId, password) {
    if (!this.adminPassword && !this.superPassword) {
      return { ok: false, error: 'Пароли не заданы в .env — вход отключён' };
    }
    const user = this.users[clientId];
    if (!user) return { ok: false, error: 'Сначала войдите в комнату' };

    if (this.superPassword && safeEqual(password || '', this.superPassword)) {
      user.role = 'superadmin';
      this.store.save();
      return { ok: true, user };
    }
    if (this.adminPassword && safeEqual(password || '', this.adminPassword)) {
      // Пароль владельца не должен понижать закреплённого главного админа.
      if (user.role !== 'superadmin') user.role = 'owner';
      this.store.save();
      return { ok: true, user };
    }
    return { ok: false, error: 'Неверный пароль администратора' };
  }

  /** Оставлено для совместимости: вход владельца. */
  claimOwner(clientId, password) {
    return this.claimAccess(clientId, password);
  }

  /**
   * Выдать/снять роль. Владелец раздаёт админку и слушателя,
   * главный админ — ещё и главного админа.
   * Роль выше своей выдать нельзя, равного по рангу изменить нельзя.
   */
  setRole(actor, targetId, role) {
    if (!this.isOwner(actor)) return { ok: false, error: 'Только владелец может менять роли' };
    if (role !== 'admin' && role !== 'user' && role !== 'superadmin') {
      return { ok: false, error: 'Неизвестная роль' };
    }
    if (role === 'superadmin' && !this.isSuperAdmin(actor)) {
      return { ok: false, error: 'Главного админа назначает только главный админ' };
    }
    if (targetId === actor.id) {
      return { ok: false, error: 'Нельзя менять собственную роль' };
    }
    const target = this.users[targetId];
    if (!target) return { ok: false, error: 'Пользователь не найден' };
    if (rankOf(target) >= rankOf(actor)) {
      return { ok: false, error: 'Нельзя менять роль равного или старшего' };
    }
    target.role = role;
    this.store.save();
    return { ok: true, user: target };
  }

  setBanned(actor, targetId, banned) {
    if (!this.isModerator(actor)) return { ok: false, error: 'Нет прав' };
    if (targetId === actor.id) return { ok: false, error: 'Нельзя забанить себя' };
    const target = this.users[targetId];
    if (!target) return { ok: false, error: 'Пользователь не найден' };
    if (rankOf(target) >= rankOf(actor)) {
      return { ok: false, error: 'Этого пользователя забанить нельзя' };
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
