/**
 * Заливка проекта на GitHub через REST API — git и gh не нужны.
 *
 * Использование (PowerShell):
 *   $env:GITHUB_TOKEN = "ghp_..."
 *   node scripts/github-push.mjs
 *
 * Необязательные переменные:
 *   GITHUB_USER — владелец репозитория (по умолчанию — владелец токена)
 *   REPO_NAME   — имя репозитория (по умолчанию sync-radio)
 *   SOURCE_DIR  — что заливать (по умолчанию deploy)
 *   PRIVATE     — "1", чтобы сделать репозиторий приватным
 *   DRY         — "1", чтобы только показать список файлов
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_DIR = path.resolve(rootDir, process.env.SOURCE_DIR || 'deploy');
const REPO_NAME = process.env.REPO_NAME || 'sync-radio';
const PRIVATE = process.env.PRIVATE === '1';
const DRY = process.env.DRY === '1';
const TOKEN = process.env.GITHUB_TOKEN || '';

const API = 'https://api.github.com';
const SKIP = new Set(['node_modules', '.git', 'data', 'tools', 'deploy', '.env']);

function collect(dir, base = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    if (entry.name === '.env' || entry.name.endsWith('.zip') || entry.name === 't.mjs') continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(abs, rel));
    else out.push({ rel, abs, size: fs.statSync(abs).size });
  }
  return out;
}

async function api(method, endpoint, body) {
  const res = await fetch(`${API}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'sync-radio-deploy',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, ok: res.ok, data };
}

function fail(step, result) {
  const msg = result?.data?.message || JSON.stringify(result?.data) || 'нет ответа';
  const details = Array.isArray(result?.data?.errors)
    ? result.data.errors.map((e) => e.message || e.code).join('; ')
    : '';
  throw new Error(`${step}: ${msg}${details ? ` (${details})` : ''}`);
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let index = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

async function main() {
  if (!fs.existsSync(SOURCE_DIR)) throw new Error(`Нет папки ${SOURCE_DIR}`);

  const files = collect(SOURCE_DIR);
  const total = files.reduce((sum, f) => sum + f.size, 0);
  console.log(`Файлов: ${files.length}, размер: ${(total / 1024).toFixed(1)} КБ`);

  if (DRY) {
    for (const f of files) console.log(`  ${f.rel}  (${f.size} Б)`);
    return;
  }

  if (!TOKEN) {
    throw new Error(
      'Нет токена. Задайте $env:GITHUB_TOKEN = "ghp_..." и запустите снова.',
    );
  }

  // 1. Кто мы
  const me = await api('GET', '/user');
  if (!me.ok) fail('Проверка токена', me);
  const owner = process.env.GITHUB_USER || me.data.login;
  console.log(`Аккаунт GitHub: ${me.data.login}`);

  // 2. Репозиторий
  let repo = await api('GET', `/repos/${owner}/${REPO_NAME}`);
  if (repo.status === 404) {
    console.log(`Создаю репозиторий ${owner}/${REPO_NAME}…`);
    const created = await api('POST', '/user/repos', {
      name: REPO_NAME,
      description: 'Sync Radio — общая очередь музыки и синхронный плеер для Discord',
      private: PRIVATE,
      has_issues: false,
      has_wiki: false,
      has_projects: false,
      auto_init: false,
    });
    if (!created.ok) fail('Создание репозитория', created);
    repo = created;
  } else if (!repo.ok) {
    fail('Поиск репозитория', repo);
  } else {
    console.log(`Репозиторий уже есть: ${owner}/${REPO_NAME}`);
  }

  // 3. Текущая ветка (если репозиторий пустой — её нет)
  let ref = await api('GET', `/repos/${owner}/${REPO_NAME}/git/ref/heads/main`);
  if (!ref.ok) {
    // Пустой репозиторий: GitHub не даёт создавать блобы, пока нет ни одного
    // коммита. Делаем стартовый коммит через Contents API.
    console.log('Репозиторий пустой — создаю первый коммит…');
    const seed = await api('PUT', `/repos/${owner}/${REPO_NAME}/contents/.gitignore`, {
      message: 'init',
      content: Buffer.from('node_modules/\n.env\ndata/\n').toString('base64'),
    });
    if (!seed.ok) fail('Стартовый коммит', seed);
    ref = await api('GET', `/repos/${owner}/${REPO_NAME}/git/ref/heads/main`);
    if (!ref.ok) fail('Чтение ветки main', ref);
  }

  let parentSha = null;
  let baseTree = null;
  if (ref.ok) {
    parentSha = ref.data.object.sha;
    const commit = await api('GET', `/repos/${owner}/${REPO_NAME}/git/commits/${parentSha}`);
    if (commit.ok) baseTree = commit.data.tree?.sha || null;
    console.log(`Обновляю ветку main (${parentSha.slice(0, 7)})`);
  }

  // 4. Блобы
  console.log('Загружаю файлы…');
  const tree = await mapLimit(files, 6, async (file) => {
    const content = fs.readFileSync(file.abs);
    const blob = await api('POST', `/repos/${owner}/${REPO_NAME}/git/blobs`, {
      content: content.toString('base64'),
      encoding: 'base64',
    });
    if (!blob.ok) fail(`Файл ${file.rel}`, blob);
    process.stdout.write('.');
    return {
      path: file.rel,
      mode: '100644',
      type: 'blob',
      sha: blob.data.sha,
    };
  });
  console.log('');

  // 5. Дерево и коммит
  const treeRes = await api('POST', `/repos/${owner}/${REPO_NAME}/git/trees`, {
    tree,
    ...(baseTree ? { base_tree: baseTree } : {}),
  });
  if (!treeRes.ok) fail('Создание дерева', treeRes);

  const commitRes = await api('POST', `/repos/${owner}/${REPO_NAME}/git/commits`, {
    message: 'Sync Radio: общая очередь, роли, приоритет, публичный хостинг',
    tree: treeRes.data.sha,
    parents: parentSha ? [parentSha] : [],
  });
  if (!commitRes.ok) fail('Создание коммита', commitRes);

  // 6. Обновляем (или создаём) ветку
  if (parentSha) {
    const upd = await api('PATCH', `/repos/${owner}/${REPO_NAME}/git/refs/heads/main`, {
      sha: commitRes.data.sha,
      force: true,
    });
    if (!upd.ok) fail('Обновление ветки', upd);
  } else {
    const mk = await api('POST', `/repos/${owner}/${REPO_NAME}/git/refs`, {
      ref: 'refs/heads/main',
      sha: commitRes.data.sha,
    });
    if (!mk.ok) fail('Создание ветки', mk);
  }

  const repoUrl = `https://github.com/${owner}/${REPO_NAME}`;
  console.log('\nГотово.');
  console.log(`  Репозиторий: ${repoUrl}`);
  console.log(`  Деплой на Render: https://render.com/deploy?repo=${repoUrl}`);
}

main().catch((error) => {
  console.error(`\nОшибка: ${error.message}`);
  process.exit(1);
});
