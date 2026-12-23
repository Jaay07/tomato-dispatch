export interface Config {
  nodeEnv: string;
  port: number;
  host: string;
  dbPath: string;

  jwtSecret: string;
  jwtTtlSeconds: number;

  adminEmail: string | null;
  adminPassword: string | null;

  evalEnabled: boolean;

  webhookSecret: string;
  webhookToleranceSeconds: number;

  dispatchRadiusM: number;
  offerTimeoutMs: number;
  riderOfflineMs: number;
  workerPollMs: number;
  workerBatchSize: number;

  etaSpeedMps: number;
  etaPickupBufferS: number;

  rateLimitEnabled: boolean;
}

function intValue(env: NodeJS.ProcessEnv, names: string[], fallback: number, min: number, max: number): number {
  for (const name of names) {
    const raw = env[name];
    if (raw !== undefined && raw !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && Number.isInteger(parsed) && parsed >= min && parsed <= max) {
        return parsed;
      }
      throw new Error(`Environment variable ${name} must be an integer between ${min} and ${max}.`);
    }
  }
  return fallback;
}

function floatValue(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw new Error(`Environment variable ${name} must be a number between ${min} and ${max}.`);
  }
  return parsed;
}

function boolValue(env: NodeJS.ProcessEnv, names: string[], fallback: boolean): boolean {
  for (const name of names) {
    const raw = env[name];
    if (raw !== undefined && raw !== '') {
      const normalized = raw.trim().toLowerCase();
      if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
      if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
      throw new Error(`Environment variable ${name} must be a boolean (true/false).`);
    }
  }
  return fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const nodeEnv = env.NODE_ENV || 'development';
  return {
    nodeEnv,
    port: intValue(env, ['PORT'], 3000, 1, 65535),
    host: env.HOST || '0.0.0.0',
    dbPath: env.DB_PATH || './data/tomato.db',

    jwtSecret: env.JWT_SECRET || 'tomato-local-development-secret-change-me',
    jwtTtlSeconds: intValue(env, ['JWT_TTL_SECONDS'], 86400, 60, 60 * 60 * 24 * 365),

    adminEmail: env.ADMIN_EMAIL || null,
    adminPassword: env.ADMIN_PASSWORD || null,

    // EVAL_ENABLED is the documented flag. ENABLE_EVAL_ACTORS and
    // EVAL_ACTORS_ENABLED are accepted aliases. Outside production the hook is
    // on by default so local runs and the test suite work without setup.
    evalEnabled: boolValue(env, ['EVAL_ENABLED', 'ENABLE_EVAL_ACTORS', 'EVAL_ACTORS_ENABLED'], nodeEnv !== 'production'),

    webhookSecret: env.WEBHOOK_SECRET || '',
    webhookToleranceSeconds: intValue(env, ['WEBHOOK_TOLERANCE_SECONDS'], 300, 1, 86400),

    dispatchRadiusM: floatValue(env, 'DISPATCH_RADIUS_M', 5000, 50, 100000),
    offerTimeoutMs: intValue(env, ['OFFER_TIMEOUT_MS'], 30000, 50, 600000),
    riderOfflineMs: intValue(env, ['RIDER_OFFLINE_MS'], 60000, 200, 3600000),
    workerPollMs: intValue(env, ['WORKER_POLL_MS'], 25, 5, 10000),
    workerBatchSize: intValue(env, ['WORKER_BATCH_SIZE'], 25, 1, 500),

    etaSpeedMps: floatValue(env, 'ETA_SPEED_MPS', 5, 0.5, 50),
    etaPickupBufferS: intValue(env, ['ETA_PICKUP_BUFFER_S'], 120, 0, 7200),

    rateLimitEnabled: boolValue(env, ['RATE_LIMIT_ENABLED'], true),
  };
}
