// 우리 반 방 저장소. 데이터 등급 '임시'(server-context.json 데이터등급 2): PostgreSQL UNLOGGED 테이블.
// 방은 만든 뒤 24시간이 지나면 학생 계획표와 함께 지운다. 학생 이름은 서버로 오지 않는다(화면이 빼고 보내고, 서버도 한 번 더 뺀다).
// 계획표는 학생 한 명이 한 줄이다(여럿이 동시에 저장해도 서로 덮어쓰지 않게, 코드룰 3).
// 설정 파일(PG_ENV_FILE)이 없으면(개발·시험) 같은 SQL 을 메모리 PGlite 로 돌린다.
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

export const KEEP_MS = 24 * 3_600_000;
export const CODE_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // 헷갈리는 0·o·1·l·i 는 뺀다
export const CODE_RE = /^[a-hj-km-np-z2-9]{5}$/;

const SCHEMA = `
CREATE UNLOGGED TABLE IF NOT EXISTS vacation_rooms (
  code text PRIMARY KEY, key_hash text NOT NULL, count int NOT NULL,
  created_ms bigint NOT NULL, expires_ms bigint NOT NULL);
CREATE INDEX IF NOT EXISTS vacation_rooms_expires_idx ON vacation_rooms(expires_ms);
CREATE UNLOGGED TABLE IF NOT EXISTS vacation_plans (
  code text NOT NULL REFERENCES vacation_rooms(code) ON DELETE CASCADE, no int NOT NULL,
  device text NOT NULL, plan jsonb, updated_ms bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (code, no));`;

export const hashKey = (key) => createHash('sha256').update(String(key)).digest('hex');
const newCode = () => Array.from(randomBytes(5), (b) => CODE_CHARS[b % CODE_CHARS.length]).join('');

async function openDb({ envFile, required }) {
  if (envFile) {
    const { default: pg } = await import('pg');
    const cfg = parseEnv(await readFile(envFile, 'utf8'));
    const pool = new pg.Pool({ connectionString: cfg.DATABASE_URL, host: cfg.PGHOST || '127.0.0.1',
      port: Number(cfg.PGPORT) || 5432, user: cfg.PGUSER, password: cfg.PGPASSWORD, database: cfg.PGDATABASE,
      max: 3, connectionTimeoutMillis: 1500, statement_timeout: 4000, lock_timeout: 1500 });
    pool.on('error', () => console.error('[vacation-db] idle connection lost'));
    return { mode: 'postgres', query: (sql, params) => pool.query(sql, params), exec: (sql) => pool.query(sql), close: () => pool.end() };
  }
  if (required) throw Error('PostgreSQL 설정(PG_ENV_FILE)이 필요합니다.');
  const { PGlite } = await import('@electric-sql/pglite'); // 개발·시험용: 꺼지면 사라진다
  const db = new PGlite();
  const query = async (sql, params) => { const r = await db.query(sql, params); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length }; };
  return { mode: 'memory', query, exec: (sql) => db.exec(sql), close: () => db.close() };
}

export async function openStore({ envFile, required = false, clock = Date.now } = {}) {
  const db = await openDb({ envFile, required });
  await db.exec(SCHEMA);
  const q = db.query;

  /** 만든 지 24시간이 지난 방을 지운다(계획표는 CASCADE 로 함께). 읽을 때도 expires_ms 를 보므로 정리 전이라도 지난 방은 안 보인다 */
  async function prune() { return (await q('DELETE FROM vacation_rooms WHERE expires_ms <= $1', [clock()])).rowCount; }
  await prune();
  const timer = setInterval(() => { void prune().catch(() => console.error('[vacation-db] expiry cleanup failed')); }, 10 * 60_000);
  timer.unref();

  return {
    mode: db.mode, prune,
    close: async () => { clearInterval(timer); await db.close(); },

    /** plans: zip 을 다시 올릴 때 넣어 둘 계획표 [{no, plan}]. 아직 어느 기기도 맡지 않은 번호(device '')로 넣는다 */
    async createRoom(count, plans = []) {
      const key = randomBytes(24).toString('base64url'), now = clock();
      for (let i = 0; i < 6; i++) { // 코드가 겹치면 다시 뽑는다(31^5 ≈ 2,860만 가지)
        const code = newCode();
        // 방과 계획표를 한 문장으로 넣는다: 하나라도 실패하면 방도 남지 않는다
        const r = await q(`WITH r AS (INSERT INTO vacation_rooms(code,key_hash,count,created_ms,expires_ms) VALUES($1,$2,$3,$4,$5)
            ON CONFLICT DO NOTHING RETURNING code),
          p AS (INSERT INTO vacation_plans(code,no,device,plan,updated_ms)
            SELECT r.code, x.no, '', x.plan, $4 FROM r, jsonb_to_recordset($6::jsonb) AS x(no int, plan jsonb))
          SELECT code FROM r`, [code, hashKey(key), count, now, now + KEEP_MS, JSON.stringify(plans)]);
        if (r.rows.length) return { code, key };
      }
      throw Error('code_busy');
    },
    async getRoom(code) {
      const r = (await q('SELECT code,key_hash,count,created_ms,expires_ms FROM vacation_rooms WHERE code=$1 AND expires_ms>$2', [code, clock()])).rows[0];
      return r ? { code: r.code, keyHash: r.key_hash, count: r.count, created: Number(r.created_ms), expires: Number(r.expires_ms) } : null;
    },
    async deleteRoom(code) { return (await q('DELETE FROM vacation_rooms WHERE code=$1', [code])).rowCount > 0; },

    async member(code, no) {
      const r = (await q('SELECT device,plan,updated_ms FROM vacation_plans WHERE code=$1 AND no=$2', [code, no])).rows[0];
      return r ? { device: r.device, plan: r.plan, updated: Number(r.updated_ms) } : null;
    },
    /** 이 기기가 이 번호를 맡는다(다른 기기가 맡고 있었으면 넘겨받는다. 계획표는 그대로 둔다) */
    async claim(code, no, device) {
      await q(`INSERT INTO vacation_plans(code,no,device) VALUES($1,$2,$3)
        ON CONFLICT (code,no) DO UPDATE SET device=EXCLUDED.device`, [code, no, device]);
    },
    /** 번호를 맡은 기기만 저장한다. 다른 기기가 넘겨받았으면 false */
    async savePlan(code, no, device, plan) {
      const now = clock();
      const r = await q('UPDATE vacation_plans SET plan=$4, updated_ms=$5 WHERE code=$1 AND no=$2 AND device=$3', [code, no, device, JSON.stringify(plan), now]);
      return r.rowCount > 0 ? now : 0;
    },
    async status(code) {
      return (await q('SELECT no,updated_ms FROM vacation_plans WHERE code=$1 ORDER BY no', [code])).rows
        .map((r) => ({ no: r.no, updated: Number(r.updated_ms) }));
    },
    async plans(code) {
      return (await q('SELECT no,plan,updated_ms FROM vacation_plans WHERE code=$1 AND plan IS NOT NULL ORDER BY no', [code])).rows
        .map((r) => ({ no: r.no, plan: r.plan, updated: Number(r.updated_ms) }));
    },
    async counts() {
      const r = (await q('SELECT (SELECT count(*) FROM vacation_rooms) AS r, (SELECT count(*) FROM vacation_plans) AS p')).rows[0];
      return { rooms: Number(r.r), plans: Number(r.p) };
    },
  };
}
