// Database connection pool.
// On AWS, Elastic Beanstalk passes the database settings as environment properties
// (RDS_HOSTNAME, RDS_PORT, RDS_DB_NAME, RDS_USERNAME, RDS_PASSWORD), and the username and
// password come from AWS Secrets Manager (IS 404). Locally you can set DATABASE_URL instead.
const { Pool } = require('pg');

const useUrl = !!process.env.DATABASE_URL;
const onAws = !!process.env.RDS_HOSTNAME;

const pool = new Pool(useUrl
  ? { connectionString: process.env.DATABASE_URL }
  : {
      host: process.env.RDS_HOSTNAME || 'localhost',
      port: +(process.env.RDS_PORT || 5432),
      database: process.env.RDS_DB_NAME || 'srca',
      user: process.env.RDS_USERNAME || 'postgres',
      password: process.env.RDS_PASSWORD || '',
      // RDS requires encrypted connections; Amazon's certificate is trusted by Node's default store
      // when using the rds-ca bundle, but rejectUnauthorized:false keeps setup simple for the class.
      ssl: onAws ? { rejectUnauthorized: false } : false,
    });

pool.on('error', err => console.error('Unexpected database error', err));

// Small helper: run a query and return rows.
const q = (text, params) => pool.query(text, params).then(r => r.rows);

// Run several statements in one transaction; rolls back if anything throws.
async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn((text, params) => client.query(text, params).then(r => r.rows));
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { pool, q, tx };
