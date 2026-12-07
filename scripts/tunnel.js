/**
 * Публичный доступ к сайту без проброса портов.
 * Поднимает сервер (если не запущен) и защищённый туннель Cloudflare,
 * который выдаёт ссылку вида https://xxx.trycloudflare.com.
 *
 * Запуск: npm run public  (или start-public.bat)
 */
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const toolsDir = path.join(rootDir, 'tools');
const PORT = Number(process.env.PORT) || 3000;

const isWindows = process.platform === 'win32';
const binaryName = isWindows ? 'cloudflared.exe' : 'cloudflared';
const binaryPath = path.join(toolsDir, binaryName);

const downloadUrl = isWindows
  ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe'
  : process.arch === 'arm64'
    ? 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-arm64'
    : 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64';

async function serverIsUp() {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/state`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureCloudflared() {
  if (fs.existsSync(binaryPath)) return binaryPath;

  console.log('  Скачиваю cloudflared (один раз, ~55 МБ)…');
  fs.mkdirSync(toolsDir, { recursive: true });

  const res = await fetch(downloadUrl, { redirect: 'follow' });
  if (!res.ok || !res.body) {
    throw new Error(`Не удалось скачать cloudflared: HTTP ${res.status}`);
  }

  const tmp = `${binaryPath}.tmp`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, binaryPath);
  if (!isWindows) fs.chmodSync(binaryPath, 0o755);

  console.log('  cloudflared готов.\n');
  return binaryPath;
}

function startServer() {
  console.log(`  Запускаю сервер на порту ${PORT}…`);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  child.on('exit', (code) => {
    console.error(`  Сервер остановился (код ${code}).`);
    process.exit(code ?? 0);
  });
  return child;
}

async function main() {
  let serverProcess = null;

  if (!(await serverIsUp())) {
    serverProcess = startServer();
    // Ждём, пока сервер начнёт отвечать.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (await serverIsUp()) break;
    }
    if (!(await serverIsUp())) {
      throw new Error('Сервер не поднялся. Запустите npm start и посмотрите ошибку.');
    }
  } else {
    console.log(`  Сервер уже работает на порту ${PORT}.`);
  }

  const binary = await ensureCloudflared();

  console.log('  Открываю публичный туннель…\n');
  const tunnel = spawn(
    binary,
    ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate'],
    { cwd: rootDir, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let announced = false;

  const handle = (chunk) => {
    const text = chunk.toString();
    const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
    if (match && !announced) {
      announced = true;
      const url = match[0];
      console.log('\n  ═══════════════════════════════════════════════');
      console.log(`  Публичная ссылка:  ${url}`);
      console.log('  ═══════════════════════════════════════════════');
      console.log('  Отправьте её друзьям. Ссылка живёт, пока открыто');
      console.log('  это окно. Перезапуск даст новую ссылку.\n');
    }
    if (process.env.TUNNEL_VERBOSE) process.stdout.write(text);
  };

  tunnel.stdout.on('data', handle);
  tunnel.stderr.on('data', handle);

  tunnel.on('exit', (code) => {
    console.error(`  Туннель закрыт (код ${code}).`);
    serverProcess?.kill();
    process.exit(code ?? 0);
  });

  process.on('SIGINT', () => {
    tunnel.kill();
    serverProcess?.kill();
    process.exit(0);
  });
}

main().catch((error) => {
  console.error(`\n  Ошибка: ${error.message}\n`);
  process.exit(1);
});
