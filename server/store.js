import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const MAX_HISTORY = 50;
const MAX_ACTIVITY = 60;

/**
 * Общее состояние комнаты: очередь, текущий трек, позиция, голосования.
 * Никакого аудио тут нет — только данные, которые видят все клиенты.
 */
export class Radio extends EventEmitter {
  constructor() {
    super();
    this.queue = [];
    this.current = null;
    this.startedAt = 0;
    this.pausedAt = 0;
    this.paused = false;
    this.history = [];
    this.activity = [];
    this.source = 'browser';
    this.discord = {
      status: 'off',
      botName: null,
      guild: null,
      channel: null,
      error: null,
    };
    // Общая статистика комнаты для портала.
    this.stats = { played: 0 };
    this._timer = null;
    this._listeners = 0;
  }

  /** Текущая позиция трека в секундах. */
  position() {
    if (!this.current) return 0;
    const duration = this.current.duration || 0;
    const raw = this.paused
      ? (this.pausedAt - this.startedAt) / 1000
      : (Date.now() - this.startedAt) / 1000;
    const pos = Math.max(0, raw);
    return duration ? Math.min(pos, duration) : pos;
  }

  snapshot() {
    return {
      queue: this.queue,
      current: this.current,
      startedAt: this.startedAt,
      pausedAt: this.pausedAt,
      paused: this.paused,
      position: this.position(),
      history: this.history.slice(0, 15),
      activity: this.activity,
      source: this.source,
      discord: this.discord,
      stats: this.stats,
      serverTime: Date.now(),
    };
  }

  _change() {
    this.emit('change');
  }

  log(text, kind = 'info') {
    this.activity.unshift({ id: randomUUID(), text, kind, at: Date.now() });
    if (this.activity.length > MAX_ACTIVITY) this.activity.length = MAX_ACTIVITY;
  }

  setListeners(count) {
    this._listeners = count;
  }

  /** Данные, которые сохраняем на диск. */
  serialize() {
    return {
      queue: this.queue,
      history: this.history.slice(0, 30),
      source: this.source,
      stats: this.stats,
    };
  }

  /** Восстанавливает очередь после перезапуска сервера. */
  restore(data = {}) {
    if (Array.isArray(data.queue)) {
      this.queue = data.queue
        .filter((track) => track && track.videoId)
        .slice(0, 200);
    }
    if (Array.isArray(data.history)) {
      this.history = data.history.slice(0, MAX_HISTORY);
    }
    if (data.stats && Number.isFinite(data.stats.played)) {
      this.stats.played = Math.max(0, Math.floor(data.stats.played));
    }
    this.source = 'browser';
    if (this.queue.length) this._advance();
  }

  setDiscord(patch) {
    this.discord = { ...this.discord, ...patch };
    this._change();
  }
  // ---------------------------------------------------------------- очередь

  enqueue(track, user) {
    const isPriority = user.role === 'owner' || user.role === 'admin';
    const item = {
      ...track,
      id: randomUUID(),
      votes: [],
      priority: isPriority,
      addedBy: { id: user.id, name: user.name, color: user.color, role: user.role },
    };

    if (isPriority) {
      // Треки админов идут вперёд, но в порядке добавления между собой.
      let index = 0;
      while (index < this.queue.length && this.queue[index].priority) index += 1;
      this.queue.splice(index, 0, item);
    } else {
      this.queue.push(item);
    }

    this.log(
      isPriority
        ? `${user.name} (приоритет) добавил «${item.title}»`
        : `${user.name} добавил «${item.title}»`,
      'add',
    );
    if (!this.current) this._advance();
    else this._change();
    return item;
  }

  remove(id, user) {
    const index = this.queue.findIndex((t) => t.id === id);
    if (index === -1) return false;
    const [track] = this.queue.splice(index, 1);
    this.log(`${user.name} убрал «${track.title}»`, 'remove');
    this._change();
    return true;
  }

  playNow(id, user) {
    const index = this.queue.findIndex((t) => t.id === id);
    if (index === -1) return false;
    const [track] = this.queue.splice(index, 1);
    this.queue.unshift(track);
    this.log(`${user.name} поставил «${track.title}» следующей`, 'add');
    if (this.current) this.next('playnow');
    else this._advance();
    return true;
  }

  clear(user) {
    if (!this.queue.length) return;
    this.queue = [];
    this.log(`${user.name} очистил очередь`, 'remove');
    this._change();
  }

  // ------------------------------------------------------------ управление

  next(reason = 'skip') {
    if (!this.current) {
      this._advance();
      return;
    }
    const title = this.current.title;
    this.log(
      reason === 'vote' ? `Голосование: пропущен «${title}»` : `Пропущен «${title}»`,
      'skip',
    );
    this._advance();
  }

  pause() {
    if (!this.current || this.paused) return;
    this.paused = true;
    this.pausedAt = Date.now();
    this._clearTimer();
    this.emit('pause');
    this._change();
  }

  resume() {
    if (!this.current || !this.paused) return;
    this.startedAt = Date.now() - (this.pausedAt - this.startedAt);
    this.pausedAt = 0;
    this.paused = false;
    this._schedule();
    this.emit('resume');
    this._change();
  }

  voteSkip(userId) {
    if (!this.current) return { skipped: false, votes: 0, needed: 0 };
    if (!this.current.votes.includes(userId)) this.current.votes.push(userId);
    const listeners = Math.max(1, this._listeners);
    const needed = listeners <= 1 ? 1 : Math.floor(listeners / 2) + 1;
    if (this.current.votes.length >= needed) {
      this.next('vote');
      return { skipped: true, votes: 0, needed };
    }
    this._change();
    return { skipped: false, votes: this.current.votes.length, needed };
  }

  setSource(source, user = { name: 'Система' }) {
    if (source !== 'browser' && source !== 'discord') throw new Error('Неизвестный режим');
    if (source === 'discord' && this.discord.status !== 'connected') {
      throw new Error('Бот ещё не подключён к голосовому каналу');
    }
    if (this.source === source) return;
    this.source = source;
    if (this.current) {
      // Бот не умеет начинать с середины трека, поэтому перезапускаем позицию.
      this.startedAt = Date.now();
      this.pausedAt = 0;
      this.paused = false;
      this._schedule();
      if (source === 'discord') this.emit('play', this.current);
    }
    this.log(
      source === 'discord'
        ? `${user.name} включил трансляцию в Discord`
        : `${user.name} вернул звук в браузер`,
      'source',
    );
    if (source === 'browser') this.emit('stop');
    this._change();
  }

  /** Плеер в браузере сообщает длительность, если сервер её не знает. */
  setDuration(videoId, duration) {
    const value = Math.round(Number(duration) || 0);
    if (!this.current || !value) return;
    if (this.current.videoId !== videoId) return;
    if (this.current.duration) return;
    this.current.duration = value;
    this._schedule();
    this._change();
  }

  /** Вызывается, когда трек закончился у плеера (браузер или Discord). */
  onTrackEnd(from, videoId) {
    if (!this.current) return;
    if (from === 'discord' && this.source !== 'discord') return;
    if (from === 'browser') {
      if (this.source !== 'browser') return;
      if (videoId && this.current.videoId !== videoId) return;
      const duration = this.current.duration || 0;
      if (duration && this.position() < duration - 6) return;
    }
    this._advance();
  }

  // --------------------------------------------------------------- служебное

  _advance() {
    // Защита от двойного переключения: таймер и событие «Idle» плеера Discord
    // могут сработать почти одновременно.
    const now = Date.now();
    if (this._lastAdvanceAt && now - this._lastAdvanceAt < 1500) return;
    this._lastAdvanceAt = now;

    if (!this.current && this.queue.length === 0) {
      this._clearTimer();
      this._change();
      return;
    }

    if (this.current) {
      this.history.unshift({ ...this.current, endedAt: Date.now() });
      if (this.history.length > MAX_HISTORY) this.history.length = MAX_HISTORY;
    }

    this.current = this.queue.shift() || null;
    this.startedAt = Date.now();
    this.pausedAt = 0;
    this.paused = false;
    this._clearTimer();

    if (this.current) {
      this.stats.played += 1;
      this._schedule();
      this.emit('play', this.current);
    } else {
      this.emit('stop');
    }
    this._change();
  }

  _schedule() {
    this._clearTimer();
    const duration = this.current?.duration || 0;
    if (!duration || this.paused) return;
    const remaining = Math.max(0, duration - this.position());
    this._timer = setTimeout(() => this._advance(), remaining * 1000 + 1200);
  }

  _clearTimer() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }
}
