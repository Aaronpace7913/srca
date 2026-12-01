// Database connection pool.
// On AWS, Elastic Beanstalk passes the database settings as environment properties
// (RDS_HOSTNAME, RDS_PORT, RDS_DB_NAME, RDS_USERNAME, RDS_PASSWORD), and the username and
// password come from AWS Secrets Manager (IS 404). Locally you can set DATABASE_URL instead.
const knex = require('knex');
const { Pool } = require('pg');

const useUrl = !!process.env.DATABASE_URL;
const onAws = !!process.env.RDS_HOSTNAME;

// On AWS, RDS_USERNAME and RDS_PASSWORD are Beanstalk "environment secrets": each holds the
// Secrets Manager secret that RDS created, which is JSON like {"username":"...","password":"..."}.
const fromSecret = (v, key) => { try { const j = JSON.parse(v); return j && typeof j === 'object' ? j[key] : v; } catch { return v; } };

const connection = useUrl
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
const tx = work => db.transaction(trx => work((sql, params) => queryRows(trx, sql, params)));

module.exports = { db, q, tx, sessionPool };
