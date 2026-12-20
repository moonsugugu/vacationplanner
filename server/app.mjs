// 방학플래너 우리 반 방 서버: 화면(index.html)과 /api 를 한 서버가 낸다. 실시간 연결 없이 HTTP 만 쓴다.
// 버셀 화면(vacationplanner-xi.vercel.app)에서도 같은 /api 를 부르므로 그 주소만 CORS 로 허락한다.
// 코드룰: HOST 기본 127.0.0.1 · 요청 경로에 동기 I/O 없음(파일은 켤 때 한 번 읽음) · 과부하 보호(19) · IP 제한 없음
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { BUSY_MESSAGE, createLoadGuard } from './load-guard.mjs';
import { openStore, hashKey, CODE_RE } from './store.mjs';

export const APP_VERSION = '1.0.0';
export const MAX_STUDENTS = 45;
const PLAN_MAX = 100_000; // 계획표 한 장(글·시간표·습관). 보통 10KB 안팎
const RESTORE_MAX = MAX_STUDENTS * PLAN_MAX + 100_000; // zip 을 다시 올릴 때 반 전체 계획표
const RESTORES_PER_MIN = 20; // ponytail: 서버 전체 분당 횟수만 센다. 남용이 보이면 IP 별로
const ALLOWED_ORIGINS = new Set(['https://vacationplanner-xi.vercel.app']);
const DEVICE_RE = /^[a-z0-9]{8,40}$/;
// jsonb 가 받지 않는 글자(짝 없는 서로게이트, NUL)는 빼고 저장한다
const BAD_CHARS = /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
// 글과 키 모두에서 PostgreSQL jsonb 가 못 받는 글자(NUL·짝 없는 서로게이트)를 뺀다
const cleanText = (v) => (typeof v === 'string' ? v.replace(BAD_CHARS, '')
  : Array.isArray(v) ? v.map(cleanText)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k.replace(BAD_CHARS, ''), cleanText(x)])) : v);
const gzipAsync = promisify(gzip);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

class Fail extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const int = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);

export async function start({ port = Number(process.env.PORT) || 3096, host = process.env.HOST || '127.0.0.1', storage = {}, clock = Date.now } = {}) {
  const store = await openStore({ ...storage, clock });
  const loadGuard = createLoadGuard();
  const bootId = randomUUID(), startedAt = Date.now();
  const seen = new Map(); // 기기 → 마지막으로 요청한 때(/health 의 학생 수)
  const stats = { studentsJoined: 0, roomsCreated: 0, errors: 0 };
  const made = new Map(); // requestId → 만든 방(같은 요청을 다시 보내면 같은 방을 돌려준다, 10분)
  let restoreWindow = 0, restoreCount = 0;

  // 화면 파일은 켤 때 한 번 읽어 둔다
  const files = new Map();
  for (const [url, name, type] of [['/', 'index.html', 'text/html; charset=utf-8'], ['/og.jpg', 'og.jpg', 'image/jpeg']]) {
    const buf = await fs.readFile(path.join(root, name)).catch(() => null);
    if (buf) files.set(url, { buf, zip: type.startsWith('text/') ? await gzipAsync(buf, { level: 6 }) : null, type });
  }
  files.set('/index.html', files.get('/'));

  const acceptsGzip = (req) => /(^|,)\s*gzip\s*(;\s*q=(1|0\.\d*[1-9]\d*))?\s*(,|$)/i.test(req.headers['accept-encoding'] || '');
  const cors = (req) => (ALLOWED_ORIGINS.has(req.headers.origin) ? { 'Access-Control-Allow-Origin': req.headers.origin, Vary: 'Origin' } : {});

  async function readJson(req, limit = 4_000, tooLarge = '계획표가 너무 커요. 글을 조금 줄여 주세요.') {
    const chunks = []; let size = 0;
    for await (const c of req) { size += c.length; if (size > limit) throw new Fail(413, 'too_large', tooLarge); chunks.push(c); }
    if (!size) return {};
    try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (v && typeof v === 'object' && !Array.isArray(v)) return v; } catch { /* 아래에서 알린다 */ }
    throw new Fail(400, 'bad_json', '보낸 자료를 읽지 못했어요.');
  }
  async function send(req, res, status, body) {
    let buf = Buffer.from(JSON.stringify(body));
    const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...cors(req) };
    if (buf.length > 2000 && acceptsGzip(req)) { buf = await gzipAsync(buf, { level: 5 }); headers['Content-Encoding'] = 'gzip'; headers.Vary = [headers.Vary, 'Accept-Encoding'].filter(Boolean).join(', '); }
    headers['Content-Length'] = buf.length;
    res.writeHead(status, headers); res.end(buf);
  }
  async function roomOf(code) {
    const room = CODE_RE.test(code || '') ? await store.getRoom(code) : null;
    if (!room) throw new Fail(404, 'no_room', '없거나 하루가 지나 사라진 방이에요. 선생님께 새 QR 을 받아 주세요.');
    return room;
  }
  const isTeacher = (req, room) => { const k = req.headers['x-teacher-key']; return typeof k === 'string' && k.length >= 16 && hashKey(k) === room.keyHash; };
  function needTeacher(req, room) { if (!isTeacher(req, room)) throw new Fail(403, 'not_teacher', '선생님 화면에서만 할 수 있어요.'); }
  const publicRoom = (room) => ({ code: room.code, count: room.count, expires: room.expires, now: clock() });
  function mark(device) { seen.set(device, Date.now()); if (seen.size > 20_000) seen.clear(); }
  /** zip 을 다시 올릴 때 온 계획표: 번호마다 하나, 이름은 빼고, 한 장 크기는 저장과 같게 */
  function restoredPlans(list, count) {
    if (list === undefined) return [];
    const bad = () => new Fail(400, 'bad_plans', 'zip 안의 계획표를 읽지 못했어요. 방학플래너에서 저장한 zip 인지 확인해 주세요.');
    if (!Array.isArray(list) || list.length > count) throw bad();
    const used = new Set();
    return list.map((p) => {
      const no = int(p?.no, 1, count), plan = p?.plan;
      if (!no || used.has(no) || !plan || typeof plan !== 'object' || Array.isArray(plan)) throw bad();
      used.add(no); delete plan.childName;
      const clean = cleanText(plan);
      if (JSON.stringify(clean).length > PLAN_MAX) throw new Fail(413, 'too_large', `${no}번 계획표가 너무 커요.`);
      return { no, plan: clean };
    });
  }
  function needDevice(v) { if (!DEVICE_RE.test(v || '')) throw new Fail(400, 'bad_device', '화면을 새로 고친 뒤 다시 해 주세요.'); return v; }

  async function api(req, res, url) {
    const seg = url.pathname.split('/').filter(Boolean).slice(1), m = req.method; // ['rooms', code?, what?, no?]
    if (seg[0] !== 'rooms') throw new Fail(404, 'not_found', '없는 주소입니다.');

    if (!seg[1] && m === 'POST') { // 선생님: 방 만들기
      if (!loadGuard.canCreateRoom()) throw new Fail(503, 'server_busy', BUSY_MESSAGE);
      // zip 다시 올리기만 본문이 크다: 큰 본문은 서버 전체 분당 횟수를 넘으면 받지 않는다
      const restoring = Number(req.headers['content-length']) > 4_000;
      if (restoring) {
        const now = Date.now();
        if (now - restoreWindow > 60_000) { restoreWindow = now; restoreCount = 0; }
        if (++restoreCount > RESTORES_PER_MIN) throw new Fail(503, 'server_busy', BUSY_MESSAGE);
      }
      const body = await readJson(req, restoring ? RESTORE_MAX : 4_000, 'zip 안의 계획표가 너무 커요.'), rid = typeof body.requestId === 'string' ? body.requestId.slice(0, 64) : '';
      if (rid && made.has(rid)) return send(req, res, 201, made.get(rid));
      const count = int(body.count, 1, MAX_STUDENTS);
      if (!count) throw new Fail(400, 'bad_count', `학생 수는 1~${MAX_STUDENTS}명으로 정해 주세요.`);
      const plans = restoredPlans(body.plans, count);
      const { code, key } = await store.createRoom(count, plans).catch((e) => {
        if (e?.code === '22P02' || e?.code === '22P05') throw new Fail(400, 'bad_plans', 'zip 안의 계획표에 저장할 수 없는 글자가 있어요.');
        throw e;
      });
      stats.roomsCreated += 1;
      const out = { code, key, room: publicRoom(await store.getRoom(code)) };
      if (rid) { made.set(rid, out); setTimeout(() => made.delete(rid), 600_000).unref(); } // 열쇠가 든 응답이라 10분 뒤 꼭 지운다
      return send(req, res, 201, out);
    }

    const room = await roomOf(seg[1]), code = room.code, what = seg[2];
    if (!what && m === 'GET') return send(req, res, 200, { ...publicRoom(room), teacher: isTeacher(req, room) });
    if (!what && m === 'DELETE') { needTeacher(req, room); await store.deleteRoom(code); return send(req, res, 200, { ok: true }); }

    // 학생 입장: 번호를 고르면 그 기기가 그 번호를 맡는다. 다른 기기가 맡고 있으면 물어본 뒤(force) 넘겨받고 저장된 계획표를 이어 쓴다
    if (what === 'join' && m === 'POST') {
      const body = await readJson(req), no = int(body.no, 1, room.count), device = needDevice(body.device);
      if (!no) throw new Fail(400, 'bad_no', `번호는 1~${room.count} 사이로 골라 주세요.`);
      const mem = await store.member(code, no);
      // zip 으로 되살린 번호(device '')도 '맞나요?' 를 물은 뒤 맡는다(다른 번호를 잘못 눌러 남의 계획표를 덮지 않게)
      if (mem && mem.device !== device && body.force !== true) return send(req, res, 200, { taken: true, restored: !mem.device });
      if (!mem?.device) stats.studentsJoined += 1;
      if (mem?.device !== device) await store.claim(code, no, device);
      mark(device);
      return send(req, res, 200, { ok: true, room: publicRoom(room), plan: mem?.plan ?? null, updated: mem?.updated ?? 0 });
    }

    // 학생: 내 계획표 저장(번호를 맡은 기기만)
    if (what === 'plans' && seg[3] && m === 'PUT') {
      const no = int(Number(seg[3]), 1, room.count);
      if (!no) throw new Fail(400, 'bad_no', '번호를 다시 확인해 주세요.');
      const body = await readJson(req, PLAN_MAX), device = needDevice(body.device);
      const plan = body.plan;
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Fail(400, 'bad_plan', '계획표를 읽지 못했어요.');
      delete plan.childName; // 이름은 서버에 두지 않는다(화면도 빼고 보낸다)
      const updated = await store.savePlan(code, no, device, cleanText(plan)).catch((e) => {
        if (e?.code === '22P02' || e?.code === '22P05') throw new Fail(400, 'bad_plan', '계획표에 저장할 수 없는 글자가 있어요.');
        throw e;
      });
      if (!updated) throw new Fail(409, 'moved', '다른 기기에서 이 번호를 가져갔어요. 번호를 다시 골라 주세요.');
      mark(device);
      return send(req, res, 200, { ok: true, updated });
    }

    // 선생님: 번호별 저장 상황(자주 부름 → 계획표 내용은 빼고), 모든 계획표(zip 저장할 때만)
    if (what === 'status' && m === 'GET') { needTeacher(req, room); return send(req, res, 200, { room: publicRoom(room), members: await store.status(code) }); }
    if (what === 'plans' && !seg[3] && m === 'GET') { needTeacher(req, room); return send(req, res, 200, { room: publicRoom(room), plans: await store.plans(code) }); }
    throw new Fail(404, 'not_found', '없는 주소입니다.');
  }

  async function health() {
    const now = Date.now(); let players = 0, activePlayers = 0;
    for (const [d, t] of seen) { if (now - t > 300_000) seen.delete(d); else { players += 1; if (now - t < 60_000) activePlayers += 1; } }
    const c = await store.counts().catch(() => ({ rooms: -1, plans: -1 }));
    return { ok: true, app: 'vacationplanner', version: APP_VERSION, storage: store.mode, revision: process.env.VACATION_RELEASE_COMMIT || null,
      players, activePlayers, rooms: c.rooms, plans: c.plans, errors: stats.errors, uptimeSec: Math.round((now - startedAt) / 1000),
      monitor: { students: players, studentsJoined: stats.studentsJoined, roomsCreated: stats.roomsCreated, bootId }, load: loadGuard.status() };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        return res.end(JSON.stringify(await health()));
      }
      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'OPTIONS') { // 버셀 화면에서 오는 미리 묻기
          res.writeHead(204, { ...cors(req), 'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE', 'Access-Control-Allow-Headers': 'Content-Type, X-Teacher-Key', 'Access-Control-Max-Age': '86400' });
          return res.end();
        }
        return await api(req, res, url);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new Fail(405, 'method', '쓸 수 없는 요청입니다.');
      const hit = files.get(url.pathname);
      if (!hit) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('없는 주소입니다.'); }
      const compressed = Boolean(hit.zip && acceptsGzip(req)), body = compressed ? hit.zip : hit.buf;
      res.writeHead(200, { 'Content-Type': hit.type, 'Cache-Control': hit.zip ? 'no-cache' : 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer', 'Content-Length': body.length, ...(hit.zip ? { Vary: 'Accept-Encoding' } : {}), ...(compressed ? { 'Content-Encoding': 'gzip' } : {}) });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      if (e?.code === 'ECONNRESET') return res.destroy(); // 학생 기기가 보내다 끊음: 서버 오류로 세지 않는다
      if (res.headersSent) return res.end();
      if (e?.code === 'ERR_INVALID_URL' || e instanceof URIError) e = new Fail(400, 'bad_url', '없는 주소입니다.');
      if (e instanceof Fail) return send(req, res, e.status, { error: e.code, message: e.message }).catch(() => res.end());
      const busy = /timeout|too many clients|ECONNREFUSED/i.test(e?.message || '');
      // 방 코드는 기록에 남기지 않는다
      if (!busy) { stats.errors += 1; console.error('[vacation]', req.method, String(req.url).split('?')[0].replace(/\/rooms\/[a-z0-9]+/, '/rooms/…'), e?.message); }
      send(req, res, busy ? 503 : 500, { error: busy ? 'server_busy' : 'server_error', message: busy ? BUSY_MESSAGE : '서버에서 문제가 생겼어요. 잠시 뒤 다시 해 주세요.' }).catch(() => res.end());
    }
  });
  server.requestTimeout = 20_000;
  await new Promise((ok, no) => { server.once('error', no); server.listen(port, host, ok); });
  return { port: server.address().port, store, loadGuard,
    close: async () => { loadGuard.stop?.(); await new Promise((ok) => { server.close(ok); server.closeAllConnections?.(); }); await store.close(); } };
}
