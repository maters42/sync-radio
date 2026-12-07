# Sync Radio — образ для любого хостинга (Render, Fly.io, VPS, Railway…)
FROM node:20-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

# yt-dlp — самостоятельный бинарник (без Python). Нужен боту, чтобы YouTube
# не блокировал серверный IP. Если сборка не сможет его скачать — образ всё
# равно соберётся (|| true), бот просто останется без Discord-звука.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates \
 && curl -fsSL -o /usr/local/bin/yt-dlp \
      https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
 && chmod +x /usr/local/bin/yt-dlp \
 && yt-dlp --version || true \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

# Зависимости отдельным слоем — быстрее пересборка.
COPY package.json package-lock.json ./
# ffmpeg-static скачивает бинарник в postinstall, поэтому скрипты не отключаем.
RUN npm ci --omit=dev

COPY . .

# Данные (очередь, пользователи, роли) — в /data, чтобы можно было подключить диск.
ENV DATA_DIR=/data
RUN mkdir -p /data
VOLUME ["/data"]

ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server/index.js"]
