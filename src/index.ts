import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { iso } from './orderJson.js';

const config = loadConfig();
if (config.nodeEnv === 'production' && !process.env.JWT_SECRET) {
  console.warn(JSON.stringify({ level: 'warn', message: 'JWT_SECRET is not set; using the development fallback secret.' }));
}
if (!config.webhookSecret) {
  console.warn(JSON.stringify({ level: 'warn', message: 'WEBHOOK_SECRET is not set; payment webhooks will be rejected.' }));
}

const handle = createApp(config);
const server = handle.app.listen(config.port, config.host, () => {
  console.log(
    JSON.stringify({
      level: 'info',
      message: 'server_started',
      time: iso(Date.now()),
      host: config.host,
      port: config.port,
      node_env: config.nodeEnv,
      eval_enabled: config.evalEnabled,
      webhook_configured: Boolean(config.webhookSecret),
      db_path: config.dbPath,
    }),
  );
});

let shuttingDown = false;
function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(JSON.stringify({ level: 'info', message: 'shutdown_started', signal }));
  handle.services.engine.stop();
  handle.services.tracker.stop();
  server.close(() => {
    void handle.close().then(() => {
      console.log(JSON.stringify({ level: 'info', message: 'shutdown_complete' }));
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(1), 8000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
