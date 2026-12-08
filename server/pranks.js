/**
 * Каталог админских шалостей.
 *
 * Все эффекты безобидные и живут только на стороне клиента: ничего не ломают,
 * не меняют очередь и не сохраняются в состояние комнаты. Сервер лишь проверяет
 * права и раздаёт событие нужному сокету.
 */

/** Шалости для конкретного участника. */
export const TARGET_PRANKS = {
  message: 'сообщение на экране',
  shake: 'тряску экрана',
  flip: 'перевёрнутый экран',
  glitch: 'глитч',
  disco: 'дискотеку',
  deviant: 'девиант',
  slow: 'замедление музыки',
  fast: 'ускорение музыки',
  mute: 'заглушил плеер',
  seek: 'перемотку трека',
  spam: 'спам Астры',
  rain: 'дождь эмодзи',
};

/** Шалости сразу для всех в комнате. */
export const GLOBAL_PRANKS = {
  disco: 'дискотеку',
  rain: 'дождь эмодзи',
  glitch: 'глитч',
};

export function isTargetPrank(kind) {
  return Object.hasOwn(TARGET_PRANKS, kind);
}

export function isGlobalPrank(kind) {
  return Object.hasOwn(GLOBAL_PRANKS, kind);
}
