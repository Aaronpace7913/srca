// Database connection pool.
// The existing Elastic Beanstalk environment identifies the original team database with
// DB_HOST/DB_NAME/DB_PORT/DB_USER and keeps its password in DB_SECRET_ARN. Those settings take
// priority when present. DATABASE_URL is supported for scratch tests, and RDS_* remains as a
// fallback for older deployments.
const { readFileSync } = require('node:fs');
const { GetSecretValueCommand, SecretsManagerClient } = require('@aws-sdk/client-secrets-manager');
const knex = require('knex');
const { Pool } = require('pg');

const useOriginalAwsDatabase = !!(process.env.DB_HOST || process.env.DB_SECRET_ARN);
const useUrl = !useOriginalAwsDatabase && !!process.env.DATABASE_URL;
const onAws = useOriginalAwsDatabase || !!process.env.RDS_HOSTNAME;

let secretCache;
let secretsManagerClient;
const secretCacheMs = 5 * 60 * 1000;

async function loadOriginalDatabasePassword() {
  // Cache the in-flight secret lookup briefly so concurrent requests do not repeatedly call AWS.
  const now = Date.now();
  if (secretCache && secretCache.expiresAt > now) return secretCache.promise;

  const promise = secretsManagerClient
    .send(new GetSecretValueCommand({ SecretId: process.env.DB_SECRET_ARN }))
    .then(result => {
      const value = result.SecretString
        || (result.SecretBinary && Buffer.from(result.SecretBinary).toString('utf8'));
      if (!value) throw new Error('The database secret is empty');

      let parsed;
      try {
        parsed = JSON.parse(value);
      } catch {
        if (value.trim()) return value;
        throw new Error('The database secret is empty');
      }

      if (parsed && typeof parsed.password === 'string' && parsed.password) return parsed.password;
      throw new Error('The database secret does not contain a password');
    })
    .catch(error => {
      const reason = error && error.name ? error.name : 'request failed';
      throw new Error(`Unable to load the database password from Secrets Manager (${reason})`);
    });

  secretCache = { promise, expiresAt: now + secretCacheMs };
  promise.catch(() => {
    if (secretCache && secretCache.promise === promise) secretCache = undefined;
  });
  return promise;
}

let originalAwsConnection;
if (useOriginalAwsDatabase) {
  const required = ['DB_HOST', 'DB_NAME', 'DB_USER', 'DB_SECRET_ARN'];
  const missing = required.filter(name => !process.env[name]);
  const region = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
  if (!region) missing.push('AWS_REGION');
  if (missing.length) {
    throw new Error(`Original database configuration is incomplete: missing ${missing.join(', ')}`);
  }
  secretsManagerClient = new SecretsManagerClient({ region });

  const port = Number(process.env.DB_PORT || 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Original database configuration has an invalid DB_PORT');
  }
  const localConnection = process.env.NODE_ENV !== 'production';
  const tunnelPort = localConnection ? process.env.DB_TUNNEL_PORT : undefined;
  if (tunnelPort && (!Number.isInteger(Number(tunnelPort)) || Number(tunnelPort) < 1 || Number(tunnelPort) > 65535)) {
    throw new Error('DB_TUNNEL_PORT must be a port between 1 and 65535');
  }
  const ssl = localConnection && process.env.DB_SSL_CA_FILE
    ? { ca: readFileSync(process.env.DB_SSL_CA_FILE, 'utf8'), servername: process.env.DB_HOST, rejectUnauthorized: true }
    : { rejectUnauthorized: false };

  originalAwsConnection = {
    host: tunnelPort ? '127.0.0.1' : process.env.DB_HOST,
    port: tunnelPort ? Number(tunnelPort) : port,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    // node-postgres accepts an async password provider, so the secret never needs to be copied
    // into an Elastic Beanstalk plain-text environment property.
    password: loadOriginalDatabasePassword,
    ssl,
    ...(localConnection ? { connectionTimeoutMillis: 5000 } : {}),
  };
}

// On AWS, RDS_USERNAME and RDS_PASSWORD are Beanstalk "environment secrets": each holds the
// Secrets Manager secret that RDS created, which is JSON like {"username":"...","password":"..."}.
const fromSecret = (v, key) => { try { const j = JSON.parse(v); return j && typeof j === 'object' ? j[key] : v; } catch { return v; } };

const connection = useOriginalAwsDatabase
  // Connection priority preserves the deployed database, then explicit URLs, then legacy/local settings.
  ? originalAwsConnection
  : useUrl
    ? process.env.DATABASE_URL
    : {
      host: process.env.RDS_HOSTNAME || 'localhost',
      port: +(process.env.RDS_PORT || 5432),
      database: process.env.RDS_DB_NAME || 'srca',
      user: fromSecret(process.env.RDS_USERNAME, 'username') || 'postgres',
      password: fromSecret(process.env.RDS_PASSWORD, 'password') || '',
      // RDS requires encrypted connections; Amazon's certificate is trusted by Node's default store
      // when using the rds-ca bundle, but rejectUnauthorized:false keeps setup simple for the class.
      ssl: onAws ? { rejectUnauthorized: false } : false,
    };

const db = knex({ client: 'pg', connection });

// connect-pg-simple retains the existing PostgreSQL session table and cookie behavior.
const sessionPool = new Pool(useUrl ? { connectionString: connection } : connection);
sessionPool.on('error', err => console.error('Unexpected session database error', err));

// Translate the existing PostgreSQL positional parameters to Knex bindings.
// Repeated and out-of-order parameters keep their original values.
function queryRows(executor, sql, params = []) {
  if (params.length === 0) return executor.raw(sql).then(result => result.rows);
  const bindings = [];
  const statement = sql.replace(/\$(\d+)/g, (_, position) => {
    bindings.push(params[Number(position) - 1]);
    return '?';
  });
  return executor.raw(statement, bindings).then(result => result.rows);
}

const q = (sql, params) => queryRows(db, sql, params);
// Transactions expose the same positional-parameter helper as ordinary queries.
const tx = work => db.transaction(trx => work((sql, params) => queryRows(trx, sql, params)));

module.exports = { db, q, tx, sessionPool };
