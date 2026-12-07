import { randomUUID } from 'node:crypto';

const MAX_CHAT = 150;
const MAX_EVENTS = 40;
const MAX_POLLS = 30;

function clean(text, max) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Общественная жизнь канала: чат, афиша событий и голосования.
 * Живёт рядом с очередью музыки, но не зависит от неё.
 */
export class Community {
  constructor() {
    this.chat = [];
    this.events = [];
    this.polls = [];
  }

  serialize() {
    return {
      chat: this.chat.slice(-MAX_CHAT),
      events: this.events,
      polls: this.polls,
    };
  }

  restore(data = {}) {
    if (Array.isArray(data.chat)) this.chat = data.chat.slice(-MAX_CHAT);
    if (Array.isArray(data.events)) {
      this.events = data.events
        .filter((event) => event && event.id && event.title)
        .sort((a, b) => (a.at || 0) - (b.at || 0))
        .slice(0, MAX_EVENTS);
    }
    if (Array.isArray(data.polls)) {
      this.polls = data.polls.filter((poll) => poll && poll.id && Array.isArray(poll.options));
    }
  }

  /** Снимок для клиента: чат обрезаем, остальное отдаём как есть. */
  snapshot() {
    return {
      chat: this.chat.slice(-80),
      events: this.events,
      polls: this.polls,
    };
  }

  // ------------------------------------------------------------------- чат

  addMessage(user, text) {
    const body = String(text || '').trim().slice(0, 500);
    if (!body) throw new Error('Пустое сообщение');
    const message = {
      id: randomUUID(),
      text: body,
      at: Date.now(),
      user: { id: user.id, name: user.name, color: user.color, role: user.role },
    };
    this.chat.push(message);
    if (this.chat.length > MAX_CHAT) this.chat.splice(0, this.chat.length - MAX_CHAT);
    return message;
  }

  // ---------------------------------------------------------------- афиша

  addEvent(user, payload = {}) {
    const title = clean(payload.title, 80);
    if (!title) throw new Error('Введите название события');
    const at = Number(payload.at);
    if (!Number.isFinite(at) || at < Date.now() - 60_000) {
      throw new Error('Укажите дату и время в будущем');
    }
    const event = {
      id: randomUUID(),
      title,
      at,
      place: clean(payload.place, 60) || 'Discord',
      note: String(payload.note || '').trim().slice(0, 300),
      createdBy: { id: user.id, name: user.name },
      createdAt: Date.now(),
    };
    this.events.push(event);
    this.events.sort((a, b) => a.at - b.at);
    if (this.events.length > MAX_EVENTS) this.events.length = MAX_EVENTS;
    return event;
  }

  removeEvent(id) {
    const before = this.events.length;
    this.events = this.events.filter((event) => event.id !== id);
    return this.events.length !== before;
  }

  // ----------------------------------------------------------- голосования

  createPoll(user, payload = {}) {
    const question = clean(payload.question, 120);
    if (!question) throw new Error('Введите вопрос');
    const options = (Array.isArray(payload.options) ? payload.options : [])
      .map((option) => clean(option, 60))
      .filter(Boolean)
      .slice(0, 8);
    if (options.length < 2) throw new Error('Нужно хотя бы два варианта ответа');
    const poll = {
      id: randomUUID(),
      question,
      options: options.map((label) => ({ id: randomUUID(), label, votes: [] })),
      multiple: Boolean(payload.multiple),
      closed: false,
      createdBy: { id: user.id, name: user.name },
      createdAt: Date.now(),
    };
    this.polls.unshift(poll);
    if (this.polls.length > MAX_POLLS) this.polls.length = MAX_POLLS;
    return poll;
  }

  vote(userId, pollId, optionId) {
    const poll = this.polls.find((item) => item.id === pollId);
    if (!poll) throw new Error('Голосование не найдено');
    if (poll.closed) throw new Error('Голосование уже закрыто');
    const option = poll.options.find((item) => item.id === optionId);
    if (!option) throw new Error('Вариант не найден');

    if (!poll.multiple) {
      for (const item of poll.options) {
        item.votes = item.votes.filter((id) => id !== userId);
      }
    }
    if (option.votes.includes(userId)) {
      option.votes = option.votes.filter((id) => id !== userId);
    } else {
      option.votes.push(userId);
    }
    return poll;
  }

  closePoll(id) {
    const poll = this.polls.find((item) => item.id === id);
    if (!poll) return false;
    poll.closed = true;
    return true;
  }

  removePoll(id) {
    const before = this.polls.length;
    this.polls = this.polls.filter((poll) => poll.id !== id);
    return this.polls.length !== before;
  }
}
