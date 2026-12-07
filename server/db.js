import fs from 'node:fs';
import path from 'node:path';

/**
 * Простое JSON-хранилище с атомарной записью и дебаунсом.
 * Данные переживают перезапуск сервера.
 */
export class JsonStore {
  constructor(file, defaults = {}) {
    this.file = file;
    this.data = structuredClone(defaults);
    this._timer = null;
    this._load();
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.data = { ...structuredClone(this.data), ...parsed };
      }
    } catch {
      // Файла ещё нет — первый запуск.
    }
  }

  /** Сохранить с задержкой (не чаще раза в 800 мс). */
  save() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      this.saveNow();
    }, 800);
  }

  saveNow() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (error) {
      console.error('[db] не удалось сохранить:', error.message);
    }
  }
}
