// 로컬 서버. 화면 파일을 내려 주고, /api/* 요청은 서버 본체(supabase/functions/api/core.js)에 넘긴다.
// 배포본(Supabase 함수)과 같은 본체를 쓰고, 키와 저장소만 이 컴퓨터의 파일을 쓴다.
//   키: 프로젝트 폴더의 .env   저장소: dev/.data (오늘 사용량, 받아 둔 정류소 목록)
// 실행: node dev/serve.mjs  →  http://localhost:5180
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, statSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApi, LIMITS } from '../supabase/functions/api/core.js';

const root = normalize(join(fileURLToPath(new URL('.', import.meta.url)), '..'));
const port = Number(process.env.PORT) || 5180;
const ENV_PATH = join(root, '.env');
const DATA_DIR = process.env.MEET_DATA_DIR || join(root, 'dev', '.data'); // 시험할 때만 다른 폴더로 바꾼다
const USAGE_PATH = join(DATA_DIR, 'usage.json');

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/* ───────── 키 ───────── */

// .env를 고치면 서버를 다시 켜지 않아도 반영되도록 파일이 바뀔 때마다 다시 읽는다.
let envCache = { mtime: -1, values: {} };
function keys() {
  try {
    const mtime = statSync(ENV_PATH).mtimeMs;
    if (mtime !== envCache.mtime) {
      const values = {};
      for (const line of readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)) {
        if (line.trim().startsWith('#')) continue;
        const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
        if (m) values[m[1]] = m[2].replace(/^["']|["']$/g, '');
      }
      envCache = { mtime, values };
    }
  } catch {
    envCache = { mtime: -1, values: {} };
  }
  // 공공데이터포털 키는 인코딩된 것(% 포함)을 넣었어도 쓸 수 있게 풀어서 둔다
  const bus = envCache.values.DATA_GO_KR_KEY || process.env.DATA_GO_KR_KEY || '';
  return {
    js: envCache.values.KAKAO_JS_KEY || process.env.KAKAO_JS_KEY || '',
    rest: envCache.values.KAKAO_REST_KEY || process.env.KAKAO_REST_KEY || '',
    bus: bus.includes('%') ? decodeURIComponent(bus) : bus,
  };
}

/* ───────── 저장소: 파일 ───────── */

const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // 한국 날짜
const freshUsage = () => ({ date: today(), ...Object.fromEntries(Object.keys(LIMITS).map((bucket) => [bucket, 0])) });
let usage = freshUsage();
if (existsSync(USAGE_PATH)) {
  try {
    const saved = JSON.parse(readFileSync(USAGE_PATH, 'utf8'));
    if (saved.date === today()) usage = { ...usage, ...saved };
  } catch {
    // 기록이 깨져서 오늘 얼마나 썼는지 알 수 없으면, 0건으로 치지 않고 다 쓴 것으로 보고 막는다.
    usage = { date: today(), ...LIMITS };
    console.error('사용량 기록(dev/.data/usage.json)을 읽지 못해 오늘은 카카오 호출을 막습니다.');
  }
}
function rollover() {
  if (usage.date !== today()) usage = freshUsage();
}
// 호출을 보내기 전에 파일에 먼저 적는다(동기). 서버가 갑자기 꺼져도 센 건수가 남는다.
function saveUsage() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(USAGE_PATH, JSON.stringify(usage));
  } catch (e) {
    console.error('사용량 기록을 저장하지 못했습니다:', e.message);
  }
}

const store = {
  async take(bucket, limit) {
    rollover();
    if (usage[bucket] >= limit) return false;
    usage[bucket]++;
    saveUsage();
    return true;
  },
  async fill(bucket, limit) {
    rollover();
    usage[bucket] = limit;
    saveUsage();
  },
  async counts() {
    rollover();
    return { ...usage };
  },
  // 도시마다 stops-<도시코드>.json 파일 하나
  async loadStops() {
    let files = [];
    try {
      files = readdirSync(DATA_DIR);
    } catch {
      return []; // 아직 받아 둔 것이 없다
    }
    const saved = [];
    for (const file of files) {
      const city = file.match(/^stops-(\w+)\.json$/)?.[1];
      if (!city) continue;
      try {
        const data = JSON.parse(readFileSync(join(DATA_DIR, file), 'utf8'));
        saved.push({ city, at: data.at, stops: data.stops });
      } catch {
        /* 깨진 파일은 무시하고 다시 받게 둔다 */
      }
    }
    return saved;
  },
  async saveStops(city, stops) {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(join(DATA_DIR, `stops-${city}.json`), JSON.stringify({ at: Date.now(), stops }));
  },
};

const api = createApi({
  keys,
  store,
  // 시험할 때만 다른 주소로 바꾼다
  bases: { kakao: process.env.KAKAO_API_BASE, navi: process.env.KAKAO_NAVI_BASE, tago: process.env.TAGO_BASE },
});

/* ───────── 서버 ───────── */

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 100_000) return {};
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    const { status, body } = await api.handle({
      method: req.method,
      path: url.pathname.slice(4),
      query: url.searchParams,
      readJson: () => readBody(req),
    });
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(body));
  }
  try {
    let path = decodeURIComponent(url.pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(root, path));
    const inside = file.startsWith(root + sep);
    const hidden = file.slice(root.length).split(sep).some((part) => part.startsWith('.')); // .env, .data 등은 내려 주지 않는다
    if (!inside || hidden) throw new Error('blocked');
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('찾을 수 없습니다');
  }
}).listen(port, () => console.log(`http://localhost:${port}`));
