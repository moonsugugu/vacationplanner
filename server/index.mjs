import { start, APP_VERSION } from './app.mjs';

const app = await start({ storage: { envFile: process.env.PG_ENV_FILE, required: process.env.NODE_ENV === 'production' } });
console.log(`방학플래너 ${APP_VERSION} — http://${process.env.HOST || '127.0.0.1'}:${app.port} (저장: ${app.store.mode})`);

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await app.close(); process.exit(0); });
