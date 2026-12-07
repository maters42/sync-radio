import { spawn } from 'node:child_process';

// yt-dlp: путь к бинарнику можно переопределить (например, на VPS).
const YTDLP_BIN = process.env.YTDLP_PATH || 'yt-dlp';
// cookies.txt от залогиненного (лучше одноразового) Google-аккаунта — самый
// надёжный бесплатный способ обойти «Sign in to confirm you're not a bot»
// на IP дата-центров. Формат Netscape, см. README.
const YTDLP_COOKIES = process.env.YTDLP_COOKIES || '';
// Прокси (http://user:pass@host:port) — если есть резидентный/платный.
const YTDLP_PROXY = process.env.YTDLP_PROXY || '';
// Порядок клиентов. tv/web_safari/web_embedded на серверных IP отдают аудио
// заметно чаще, чем web. Можно переопределить через YTDLP_CLIENTS.
const YTDLP_CLIENTS = process.env.YTDLP_CLIENTS || 'tv,web_safari,web_embedded,android,ios';

/** Проверяет, доступен ли yt-dlp в PATH (кэширует результат). */
let ytdlpAvailable = null;

function hasYtDlp() {
  if (ytdlpAvailable !== null) return ytdlpAvailable;
  return new Promise((resolve) => {
    try {
      const child = spawn(YTDLP_BIN, ['--version'], { stdio: 'ignore' });
      child.on('error', () => {
        ytdlpAvailable = false;
        resolve(false);
      });
      child.on('close', (code) => {
        ytdlpAvailable = code === 0;
        resolve(ytdlpAvailable);
      });
    } catch {
      ytdlpAvailable = false;
      resolve(false);
    }
  });
}

/** Аудиопоток через yt-dlp (надёжнее при защите YouTube). */
function ytdlpStream(url) {
  const args = [
    '-f',
    'bestaudio/best',
    '-o',
    '-',
    '--no-playlist',
    '--quiet',
    '--no-warnings',
    '--no-progress',
    '--retries',
    '3',
    '--fragment-retries',
    '3',
    '--socket-timeout',
    '15',
    '--extractor-args',
    `youtube:player_client=${YTDLP_CLIENTS}`,
  ];
  if (YTDLP_COOKIES) args.push('--cookies', YTDLP_COOKIES);
  if (YTDLP_PROXY) args.push('--proxy', YTDLP_PROXY);
  args.push(url);

  const child = spawn(YTDLP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });

  // Копим stderr, чтобы показать реальную причину вместо немого обрыва.
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (stderr.length < 4000) stderr += chunk;
  });
  child.on('error', (error) => {
    console.error('[discord] yt-dlp spawn:', error.message);
  });
  child.on('close', (code) => {
    if (code && code !== 0 && stderr.trim()) {
      const tail = stderr.trim().split('\n').slice(-4).join(' | ');
      console.error(`[discord] yt-dlp exit ${code}: ${tail}`);
    }
  });

  const stream = child.stdout;
  // Даёт обработчику ошибок доступ к последней строке stderr.
  stream.ytdlpError = () => stderr.trim().split('\n').slice(-3).join(' | ');
  return stream;
}

/**
 * Понятный текст вместо технического «Could not prepare player».
 * YouTube на IP дата-центров отдаёт заглушку, и библиотеки падают так.
 */
function humanizePlayError(message) {
  const text = String(message || '');
  if (/Could not prepare player|Could not play|player script|n-sig|signature/i.test(text)) {
    return 'YouTube заблокировал сервер (IP дата-центра). Добавьте cookies (YTDLP_COOKIES) или слушайте в режиме «🎵 Браузер».';
  }
  if (/Sign in to confirm|not a bot|confirm your age|429|Too Many Requests/i.test(text)) {
    return 'YouTube требует вход/капчу для серверного IP. Добавьте cookies в YTDLP_COOKIES (см. README) или слушайте в режиме «🎵 Браузер».';
  }
  if (/Video unavailable|Private video|removed/i.test(text)) {
    return 'Видео недоступно (удалено или закрытое).';
  }
  return text;
}

/**
 * Discord-бот. Все зависимости грузятся динамически: если их нет или
 * токен не задан, сайт продолжает работать в браузерном режиме.
 */
export class DiscordBot {
  constructor(radio, config = {}) {
    this.radio = radio;
    this.config = config;
    this.client = null;
    this.connection = null;
    this.player = null;
    this.ytdl = null;
    this.voice = null;
    this.discord = null;
    this.started = false;
    this._stopping = false;
  }

  /** Ссылка-приглашение бота на сервер (права: Connect, Speak, Send Messages, Embed Links). */
  inviteUrl() {
    const clientId = this.config.clientId || this.config.token;
    if (!/^\d{17,20}$/.test(clientId || '')) return null;
    return (
      `https://discord.com/oauth2/authorize?client_id=${clientId}` +
      '&scope=bot&permissions=3165184'
    );
  }

  /**
   * Возвращает текст проблемы, если строка не похожа на токен бота,
   * и null, если формат нормальный.
   */
  diagnoseToken(token) {
    const value = String(token || '').trim();
    if (!value) return 'DISCORD_TOKEN не задан в .env';

    // ID приложения / бота — 17–20 цифр.
    if (/^\d{17,20}$/.test(value)) {
      return 'В DISCORD_TOKEN указан ID приложения. Токен — на вкладке Bot → Reset Token.';
    }
    // Public Key из General Information — 64 hex-символа.
    if (/^[0-9a-f]{64}$/i.test(value)) {
      return 'В DISCORD_TOKEN указан Public Key (64 hex-символа). Он не подходит для входа — нужен токен с вкладки Bot → Reset Token.';
    }
    // Client Secret из OAuth2 — 32 символа, часто с «-» и «_».
    if (/^[A-Za-z0-9_-]{32}$/.test(value)) {
      return 'В DISCORD_TOKEN указан Client Secret (32 символа). Он не подходит для входа — нужен токен с вкладки Bot → Reset Token.';
    }
    // Настоящий токен состоит из трёх частей через точку.
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)) {
      return 'DISCORD_TOKEN не похож на токен бота. Нужна строка из трёх частей через точку (MTU3...abc.XXXXXX.YYYY) с вкладки Bot → Reset Token.';
    }
    return null;
  }

  async start() {
    if (this.started) return;
    this.started = true;

    this.radio.setDiscord({ invite: this.inviteUrl() });

    if (!this.config.token) {
      this.radio.setDiscord({
        status: 'off',
        error: 'DISCORD_TOKEN не задан в .env',
      });
      return;
    }

    // Проверяем типичные ошибки: в .env попадает не токен, а соседнее поле
    // из панели разработчика. Discord отвечает на такое просто 401.
    const tokenProblem = this.diagnoseToken(this.config.token);
    if (tokenProblem) {
      this.radio.setDiscord({
        status: 'error',
        error: tokenProblem,
        invite: this.inviteUrl(),
      });
      console.warn(`[discord] ${tokenProblem}`);
      return;
    }

    this.radio.setDiscord({ status: 'starting', error: null });

    try {
      const [discord, voice, ytdlModule] = await Promise.all([
        import('discord.js'),
        import('@discordjs/voice'),
        import('@distube/ytdl-core'),
      ]);
      this.discord = discord;
      this.voice = voice;
      this.ytdl = ytdlModule.default;
    } catch (error) {
      console.error('[discord] зависимости не установлены:', error.message);
      this.radio.setDiscord({
        status: 'error',
        error: 'Зависимости бота не установлены. Выполните npm install',
      });
      return;
    }

    const { Client, GatewayIntentBits } = this.discord;
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });

    this.client.once('clientReady', () => this._onReady().catch(() => {}));
    this.client.on('error', (error) => {
      console.error('[discord]', error);
      this.radio.log(`Discord: ${error.message}`, 'error');
    });

    try {
      await this.client.login(this.config.token);
    } catch (error) {
      this.radio.setDiscord({
        status: 'error',
        error: `Не удалось войти в Discord: ${error.message}`,
      });
    }
  }

  async _onReady() {
    this.radio.setDiscord({
      status: 'ready',
      botName: this.client.user?.username || null,
      error: null,
    });
    console.log(`[discord] вошли как ${this.client.user?.tag}`);

    const guilds = [...this.client.guilds.cache.values()];
    console.log(`[discord] серверов: ${guilds.length}${guilds.length ? ` (${guilds.map((g) => g.name).join(', ')})` : ''}`);
    if (guilds.length === 0) {
      this.radio.setDiscord({
        status: 'error',
        error: `Бот ${this.client.user?.username} не состоит ни на одном сервере. Пригласите его по ссылке-приглашению.`,
      });
      return;
    }

    if (this.config.voiceChannelId) {
      try {
        await this.join(this.config.voiceChannelId);
      } catch (error) {
        this.radio.setDiscord({
          status: 'error',
          error: `Не удалось войти в голосовой канал: ${error.message}`,
        });
      }
    }
  }

  async join(channelId) {
    if (!this.client?.isReady()) throw new Error('Бот ещё не подключился к Discord');
    if (!channelId) throw new Error('Не указан ID голосового канала');

    let channel;
    try {
      channel = await this.client.channels.fetch(channelId);
    } catch {
      throw new Error(
        'Канал не найден. Проверьте ID и что бот добавлен на этот сервер с правом «Просмотр каналов».',
      );
    }
    if (!channel) {
      throw new Error('Канал не найден. Проверьте ID голосового канала.');
    }
    if (typeof channel.isVoiceBased !== 'function' || !channel.isVoiceBased()) {
      throw new Error('Это не голосовой канал');
    }

    const {
      joinVoiceChannel,
      createAudioPlayer,
      AudioPlayerStatus,
      VoiceConnectionStatus,
      NoSubscriberBehavior,
    } = this.voice;

    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        /* ignore */
      }
    }

    this.connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: true,
      selfMute: false,
    });

    this.player = createAudioPlayer({
      behaviors: { noSubscriber: NoSubscriberBehavior.Play },
    });
    this.connection.subscribe(this.player);

    this.player.on(AudioPlayerStatus.Idle, () => {
      if (this._stopping) {
        this._stopping = false;
        return;
      }
      this.radio.onTrackEnd('discord');
    });

    this.player.on('error', (error) => {
      if (this._stopping || /Premature close|aborted/i.test(error.message)) return;
      console.error('[discord] player:', error.message);
      this.radio.log(`Ошибка плеера Discord: ${humanizePlayError(error.message)}`, 'error');
      this.radio.onTrackEnd('discord');
    });

    this.connection.on(VoiceConnectionStatus.Disconnected, () => {
      this.radio.setDiscord({ status: 'ready', guild: null, channel: null });
      if (this.radio.source === 'discord') {
        try {
          this.radio.setSource('browser', { name: 'Система' });
        } catch {
          /* ignore */
        }
      }
    });

    this.radio.setDiscord({
      status: 'connected',
      guild: channel.guild.name,
      channel: channel.name,
      error: null,
    });
    this.radio.log(`Бот подключён к каналу «${channel.name}»`, 'discord');

    if (this.radio.source === 'discord' && this.radio.current) {
      this.play(this.radio.current);
    }

    return { guild: channel.guild.name, channel: channel.name };
  }

  /** Аудиопоток для трека: yt-dlp → @distube/ytdl-core. */
  async audioStream(url) {
    if (await hasYtDlp()) {
      return ytdlpStream(url);
    }

    const mod = await import('@distube/ytdl-core');
    const { Ytdl, Quality } = mod;

    if (typeof Ytdl === 'function') {
      // API v5: класс Ytdl с методами getInfo/download.
      this._yt = this._yt || new Ytdl();
      const info = await this._yt.getInfo(url);
      return this._yt.download(info, {
        quality: Quality?.HighestAudio ?? 'highestaudio',
        filter: { hasAudio: true, hasVideo: false },
      });
    }

    // API v4 и старше: функция ytdl(url, options).
    const legacy = mod.default?.default || mod.default || mod;
    if (typeof legacy === 'function') {
      return legacy(url, {
        filter: 'audioonly',
        quality: 'highestaudio',
        highWaterMark: 1 << 25,
        dlChunkSize: 0,
      });
    }

    throw new Error('Не удалось загрузить аудио: установите yt-dlp');
  }

  /** PCM → ffmpeg → s16le, пригодный для Discord. */
  async _rawResource(input) {
    const { createAudioResource, StreamType } = this.voice;

    const ffmpegPath = await this._ffmpegPath();
    if (!ffmpegPath) {
      throw new Error('Не найден ffmpeg. Установите ffmpeg или выполните npm install ffmpeg-static');
    }

    const ffmpeg = spawn(
      ffmpegPath,
      [
        '-analyzeduration',
        '0',
        '-loglevel',
        '0',
        '-i',
        'pipe:0',
        '-f',
        's16le',
        '-ar',
        '48000',
        '-ac',
        '2',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'ignore'] },
    );

    ffmpeg.on('error', (error) => {
      console.error('[discord] ffmpeg:', error.message);
    });
    ffmpeg.stdin.on('error', () => {
      /* поток мог закрыться при пропуске трека */
    });
    ffmpeg.on('close', () => {
      if (!input.destroyed) input.destroy();
    });

    this._ffmpeg = ffmpeg;
    input.pipe(ffmpeg.stdin);

    return createAudioResource(ffmpeg.stdout, { inputType: StreamType.Raw });
  }

  /** Путь к ffmpeg: сначала ffmpeg-static, затем системный. */
  async _ffmpegPath() {
    if (this._ffmpegPathCache !== undefined) return this._ffmpegPathCache;
    try {
      const mod = await import('ffmpeg-static');
      const candidate = mod.default || mod;
      if (typeof candidate === 'string' && candidate) {
        this._ffmpegPathCache = candidate;
        return candidate;
      }
    } catch {
      /* переходим к системному ffmpeg */
    }
    this._ffmpegPathCache = 'ffmpeg';
    return this._ffmpegPathCache;
  }

  async play(track) {
    if (!this.player || !this.connection) return;
    if (!track) {
      this.stop();
      return;
    }

    const { createAudioResource, demuxProbe, StreamType } = this.voice;

    try {
      const url = `https://www.youtube.com/watch?v=${track.videoId}`;
      const stream = await this.audioStream(url);
      stream.on('error', (error) => {
        // При пропуске трека поток обрывается намеренно — это не ошибка.
        if (this._stopping || /Premature close|aborted/i.test(error.message)) return;
        const detail =
          typeof stream.ytdlpError === 'function' ? stream.ytdlpError() : '';
        console.error('[discord] stream:', error.message, detail ? `| yt-dlp: ${detail}` : '');
      });

      // Пробуем отдать opus напрямую, иначе перекодируем PCM через ffmpeg.
      let resource = null;
      if (typeof demuxProbe === 'function') {
        try {
          const probe = await demuxProbe(stream);
          if (probe.type === 'webm/opus' || probe.type === 'ogg/opus' || probe.type === 'opus') {
            resource = createAudioResource(probe.stream, { inputType: probe.type });
          } else {
            resource = await this._rawResource(probe.stream);
          }
        } catch (error) {
          console.warn('[discord] probe:', error.message);
        }
      }
      if (!resource) resource = await this._rawResource(stream);

      this.player.play(resource);
      if (this.radio.paused) this.player.pause();
      this.announce(track);
    } catch (error) {
      console.error('[discord] play:', error.message);
      this.radio.log(`Не удалось включить в Discord: ${humanizePlayError(error.message)}`, 'error');
      setTimeout(() => this.radio.onTrackEnd('discord'), 1500);
    }
  }

  pause() {
    this.player?.pause();
  }

  resume() {
    this.player?.unpause();
  }

  stop() {
    if (!this.player) return;
    const status = this.player.state?.status;
    if (status === this.voice?.AudioPlayerStatus?.Idle) return;
    this._stopping = true;
    this.player.stop(true);
    this._killFfmpeg();
    setTimeout(() => {
      this._stopping = false;
    }, 1200);
  }

  _killFfmpeg() {
    if (this._ffmpeg) {
      try {
        this._ffmpeg.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      this._ffmpeg = null;
    }
  }

  leave() {
    this.stop();
    if (this.connection) {
      try {
        this.connection.destroy();
      } catch {
        /* ignore */
      }
    }
    this.connection = null;
    this.player = null;
    this.radio.setDiscord({ status: 'ready', guild: null, channel: null });
  }

  listChannels() {
    if (!this.client?.isReady()) throw new Error('Бот ещё не подключился к Discord');
    const guilds = [];
    for (const guild of this.client.guilds.cache.values()) {
      const channels = guild.channels.cache
        .filter((channel) => channel.isVoiceBased())
        .map((channel) => ({ id: channel.id, name: channel.name }));
      guilds.push({ id: guild.id, name: guild.name, channels });
    }
    return { guilds };
  }

  async announce(track) {
    const channelId = this.config.textChannelId;
    if (!channelId || !this.client?.isReady()) return;
    try {
      const channel = await this.client.channels.fetch(channelId);
      if (!channel?.isTextBased?.()) return;
      const { EmbedBuilder } = this.discord;
      const embed = new EmbedBuilder()
        .setColor(0x8b5cf6)
        .setTitle(track.title)
        .setURL(track.url)
        .setDescription(
          `${track.artist} · добавил ${track.addedBy?.name || 'кто-то из слушателей'}`,
        )
        .setThumbnail(track.thumbnail);
      await channel.send({ embeds: [embed] });
    } catch {
      /* объявление не критично */
    }
  }
}
