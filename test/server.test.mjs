// 우리 반 방 서버 시험: 메모리 PGlite 로 돌린다. 실행: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from '../server/app.mjs';
import { KEEP_MS } from '../server/store.mjs';

let now = Date.UTC(2026, 11, 21, 1);
const app = await start({ port: 0, clock: () => now });
const base = `http://127.0.0.1:${app.port}`;
const call = async (method, path, body, headers = {}) => {
  const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null), headers: r.headers };
};
test.after(() => app.close());

test('방 만들기 → 입장 → 저장 → 선생님이 받기 → 하루 뒤 사라짐', async () => {
  const made = await call('POST', '/api/rooms', { count: 25, requestId: 'r1' });
  assert.equal(made.status, 201);
  const { code, key } = made.body;
  assert.match(code, /^[a-z2-9]{5}$/);
  assert.equal(made.body.room.expires, now + KEEP_MS);
  assert.deepEqual((await call('POST', '/api/rooms', { count: 25, requestId: 'r1' })).body.code, code, '같은 요청은 같은 방');
  const T = { 'X-Teacher-Key': key };

  assert.equal((await call('GET', `/api/rooms/${code}`)).body.teacher, false);
  assert.equal((await call('GET', `/api/rooms/${code}`, null, T)).body.teacher, true);

  const join = await call('POST', `/api/rooms/${code}/join`, { no: 7, device: 'deviceaaa1' });
  assert.equal(join.body.ok, true);
  assert.equal(join.body.plan, null);

  const plan = { childName: '홍길동', schoolName: '문수초', blocks: [{ id: 1, start: '07:00', end: '08:00', activity: '운동', color: '#ff0000' }] };
  const saved = await call('PUT', `/api/rooms/${code}/plans/7`, { device: 'deviceaaa1', plan });
  assert.equal(saved.status, 200);

  // 다른 기기는 물어본 뒤에만 넘겨받고, 넘겨받으면 저장된 계획표를 이어 쓴다(이름은 서버에 없다)
  assert.equal((await call('POST', `/api/rooms/${code}/join`, { no: 7, device: 'devicebbb2' })).body.taken, true);
  const taken = await call('POST', `/api/rooms/${code}/join`, { no: 7, device: 'devicebbb2', force: true });
  assert.equal(taken.body.plan.schoolName, '문수초');
  assert.equal(taken.body.plan.childName, undefined);
  assert.equal((await call('PUT', `/api/rooms/${code}/plans/7`, { device: 'deviceaaa1', plan })).status, 409, '넘겨준 기기는 더 못 쓴다');

  assert.equal((await call('GET', `/api/rooms/${code}/status`)).status, 403, '열쇠 없이는 못 본다');
  const status = await call('GET', `/api/rooms/${code}/status`, null, T);
  assert.deepEqual(status.body.members.map((m) => m.no), [7]);
  const all = await call('GET', `/api/rooms/${code}/plans`, null, T);
  assert.equal(all.body.plans[0].plan.blocks[0].activity, '운동');

  now += KEEP_MS - 1;
  assert.equal((await call('GET', `/api/rooms/${code}`)).status, 200, '24시간 직전에는 있다');
  now += 1;
  assert.equal((await call('GET', `/api/rooms/${code}`)).status, 404, '24시간이 되면 안 보인다');
  assert.equal(await app.store.prune(), 1);
  assert.deepEqual(await app.store.counts(), { rooms: 0, plans: 0 }, '계획표도 함께 지워진다');
});

test('잘못된 입력은 막는다', async () => {
  assert.equal((await call('POST', '/api/rooms', { count: 0 })).status, 400);
  assert.equal((await call('POST', '/api/rooms', { count: 46 })).status, 400);
  const { code, key } = (await call('POST', '/api/rooms', { count: 3 })).body;
  assert.equal((await call('POST', `/api/rooms/${code}/join`, { no: 4, device: 'deviceaaa1' })).status, 400, '학생 수보다 큰 번호');
  assert.equal((await call('POST', `/api/rooms/${code}/join`, { no: 1, device: 'x' })).status, 400, '꼴이 틀린 기기');
  assert.equal((await call('PUT', `/api/rooms/${code}/plans/1`, { device: 'deviceaaa1', plan: {} })).status, 409, '입장 안 한 기기');
  await call('POST', `/api/rooms/${code}/join`, { no: 1, device: 'deviceaaa1' });
  assert.equal((await call('PUT', `/api/rooms/${code}/plans/1`, { device: 'deviceaaa1', plan: [1] })).status, 400);
  assert.equal((await call('PUT', `/api/rooms/${code}/plans/1`, { device: 'deviceaaa1', plan: { t: 'x'.repeat(120_000) } })).status, 413);
  // 반쪽 이모지·NUL 이 든 글도 500 없이 저장된다(jsonb 가 받지 않는 글자만 빠진다)
  assert.equal((await call('PUT', `/api/rooms/${code}/plans/1`, { device: 'deviceaaa1', plan: { planTitle: '방학\ud83d', goal: { a: 'a\u0000b😀' } } })).status, 200);
  const one = (await call('GET', `/api/rooms/${code}/plans`, undefined, { 'X-Teacher-Key': key })).body.plans[0].plan;
  assert.deepEqual([one.planTitle, one.goal.a], ['방학', 'ab😀']);
  assert.equal((await call('GET', '/api/rooms/zzzzz')).status, 404);
  assert.equal((await call('GET', '/api/rooms/../health')).status, 404);
  assert.equal((await fetch(base + '//%E0%A4%A')).status, 400, '꼴이 틀린 주소');
  assert.equal((await call('GET', `/api/rooms/${code}`)).status, 200, '그 뒤에도 서버가 살아 있다');
  assert.equal((await call('DELETE', `/api/rooms/${code}`)).status, 403);
  assert.equal((await call('DELETE', `/api/rooms/${code}`, null, { 'X-Teacher-Key': key })).status, 200);
  assert.equal((await call('GET', `/api/rooms/${code}`)).status, 404);
});

test('버셀 화면만 CORS 로 허락하고, 화면과 /health 를 낸다', async () => {
  const pre = await fetch(base + '/api/rooms', { method: 'OPTIONS', headers: { Origin: 'https://vacationplanner-xi.vercel.app' } });
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://vacationplanner-xi.vercel.app');
  const other = await fetch(base + '/api/rooms', { method: 'OPTIONS', headers: { Origin: 'https://evil.example' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /방학플래너/);
  const health = await (await fetch(base + '/health')).json();
  assert.equal(health.app, 'vacationplanner');
  assert.ok('load' in health && 'monitor' in health);
});
