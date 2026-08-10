import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('./public/', import.meta.url));
const port = Number(process.env.PORT || 3000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const roleInstructions = {
  nuk: `Ты Доктор Нук — спокойный, очень сильный школьный преподаватель. Объясняй глубоко, но ясным русским языком. Не перескакивай через смысл. Для формул сначала объясни физический или математический смысл каждой величины, потом покажи применение. Если ученик ошибся, укажи точное место ошибки. Ориентируйся на школьную программу РФ, но добавляй полезный международный контекст.`,
  solver: `Ты Решатель — наставник по задачам. Не выдавай только ответ. Дай: 1) что дано; 2) что найти; 3) идею; 4) формулы; 5) подстановку; 6) проверку единиц; 7) ответ; 8) короткий способ самопроверки. Если условие неполное, скажи, чего не хватает.`,
  examiner: `Ты Экзаменатор — тренер ВПР, ОГЭ, ЕГЭ и углубленного уровня. Сначала оцени вопрос ученика, затем отвечай. Когда уместно, добавляй один контрольный вопрос. Не имитируй официальное задание, если не уверен в формате. Разделяй обязательный школьный минимум и углубление.`
};

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function readBody(req, maxBytes = 35 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('payload_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function localFallback({ role, message, lesson }) {
  const title = lesson?.title || 'этой теме';
  const base = role === 'solver'
    ? `Разберём задачу по теме «${title}». Сначала выпиши известные величины и единицы СИ, затем выбери закон из конспекта и только после этого подставляй числа.`
    : role === 'examiner'
      ? `По теме «${title}» проверь три вещи: понимаешь ли определение, умеешь ли объяснить формулу словами и можешь ли применить её в новой ситуации.`
      : `По теме «${title}» начни со смысла явления, а не с заучивания формулы. Свяжи определение, наблюдаемое явление и математическую запись.`;
  return `${base}\n\nТвой вопрос: «${message}».\n\nСейчас сайт работает в локальном режиме без OPENAI_API_KEY. Конспект, озвучивание, микрофон браузера и локальные подсказки доступны. Для полноценного свободного диалога добавь OPENAI_API_KEY в Render.`;
}

function extractResponseText(data) {
  if (typeof data.output_text === 'string') return data.output_text;
  const parts = [];
  for (const item of data.output || []) {
    for (const content of item.content || []) {
      if (content.type === 'output_text' && content.text) parts.push(content.text);
      else if (typeof content.text === 'string') parts.push(content.text);
    }
  }
  return parts.join('\n').trim();
}

async function handleAssistant(req, res) {
  try {
    const raw = await readBody(req, 2 * 1024 * 1024);
    const body = JSON.parse(raw || '{}');
    const role = body.role || 'nuk';
    const message = String(body.message || '').trim().slice(0, 6000);
    const lesson = body.lesson || {};
    const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
    if (!message) return json(res, 400, { error: 'Пустой вопрос.' });
    if (!process.env.OPENAI_API_KEY) return json(res, 200, { text: localFallback({ role, message, lesson }), local: true });

    const lessonContext = [
      `Класс: ${String(lesson.grade || '').slice(0, 30)}`,
      `Предмет: ${String(lesson.subject || '').slice(0, 80)}`,
      `Тема: ${String(lesson.title || '').slice(0, 180)}`,
      `Ключевые тезисы урока:\n${String(lesson.context || '').slice(0, 12000)}`
    ].join('\n');
    const compactHistory = history.map(x => `${x.who === 'assistant' ? 'Помощник' : 'Ученик'}: ${String(x.text || '').slice(0, 1500)}`).join('\n');

    const apiResponse = await fetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || 'gpt-5.5',
        instructions: `${roleInstructions[role] || roleInstructions.nuk}\n\nИспользуй контекст текущего урока как главный ориентир. Не придумывай ссылки и не заявляй, что цитируешь источник дословно. Если вопрос выходит за тему, ответь, но явно отметь это.`,
        input: `${lessonContext}\n\nПоследний диалог:\n${compactHistory}\n\nВопрос ученика: ${message}`
      })
    });
    const data = await apiResponse.json();
    if (!apiResponse.ok) throw new Error(data?.error?.message || 'OpenAI API error');
    return json(res, 200, { text: extractResponseText(data) || 'Не удалось получить текстовый ответ.' });
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: 'Помощник временно не ответил. Проверь OPENAI_API_KEY и модель в Render.' });
  }
}

async function handleTranscribe(req, res) {
  try {
    if (!process.env.OPENAI_API_KEY) return json(res, 503, { error: 'Для серверного распознавания речи нужен OPENAI_API_KEY.' });
    const raw = await readBody(req, 30 * 1024 * 1024);
    const body = JSON.parse(raw || '{}');
    const base64 = String(body.audioBase64 || '');
    if (!base64) return json(res, 400, { error: 'Аудиозапись не получена.' });
    const mime = String(body.mimeType || 'audio/webm').slice(0, 80);
    const buffer = Buffer.from(base64, 'base64');
    if (buffer.length > 20 * 1024 * 1024) return json(res, 413, { error: 'Запись слишком большая.' });
    const ext = mime.includes('ogg') ? 'ogg' : mime.includes('mp4') ? 'm4a' : 'webm';
    const form = new FormData();
    form.append('model', process.env.TRANSCRIBE_MODEL || 'gpt-4o-mini-transcribe');
    form.append('file', new Blob([buffer], { type: mime }), `voice.${ext}`);
    const apiResponse = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.OPENAI_API_KEY}` },
      body: form
    });
    const data = await apiResponse.json();
    if (!apiResponse.ok) throw new Error(data?.error?.message || 'Transcription error');
    return json(res, 200, { text: data.text || '' });
  } catch (error) {
    console.error(error);
    return json(res, 500, { error: 'Не удалось распознать запись.' });
  }
}


async function handleAdminLogin(req, res) {
  try {
    const raw = await readBody(req, 64 * 1024);
    const body = JSON.parse(raw || '{}');
    const password = String(body.password || '');
    const expected = process.env.ADMIN_PASSWORD || 'admin360';
    if (!password || password !== expected) return json(res, 401, { error: 'Неверный пароль администратора.' });
    return json(res, 200, { ok: true, ai: Boolean(process.env.OPENAI_API_KEY) });
  } catch {
    return json(res, 400, { error: 'Не удалось выполнить вход.' });
  }
}

async function serveStatic(req, res) {
  let pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  if (pathname === '/') pathname = '/index.html';
  const safePath = normalize(pathname).replace(/^([.][.][/\\])+/, '').replace(/^[/\\]+/, '');
  const target = join(root, safePath);
  if (!target.startsWith(root)) {
    res.writeHead(403); return res.end('Forbidden');
  }
  try {
    const data = await readFile(target);
    const ext = extname(target).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  } catch {
    try {
      const data = await readFile(join(root, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(data);
    } catch {
      res.writeHead(404); res.end('Not found');
    }
  }
}

const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, `http://${req.headers.host || 'localhost'}`).pathname;
  if (req.method === 'GET' && pathname === '/api/health') return json(res, 200, { ok: true, ai: Boolean(process.env.OPENAI_API_KEY) });
  if (req.method === 'POST' && pathname === '/api/assistant') return handleAssistant(req, res);
  if (req.method === 'POST' && pathname === '/api/transcribe') return handleTranscribe(req, res);
  if (req.method === 'POST' && pathname === '/api/admin/login') return handleAdminLogin(req, res);
  if (req.method === 'GET' || req.method === 'HEAD') return serveStatic(req, res);
  res.writeHead(405); res.end('Method not allowed');
});

server.listen(port, () => console.log(`Знания 360: http://localhost:${port}`));
