const { existsSync } = require('node:fs');
const path = require('node:path');

if (process.env.SRCA_LOCAL_DATABASE === '1') {
  if (!process.env.DATABASE_URL || process.env.DB_HOST || process.env.DB_SECRET_ARN) {
    console.error('Set DATABASE_URL to the development database and clear DB_HOST and DB_SECRET_ARN.');
    process.exit(1);
  }
} else {
  const config = path.join(__dirname, '../../.env.aws');
  if (existsSync(config)) process.loadEnvFile(config);
  if (!process.env.DB_HOST || !process.env.DB_SECRET_ARN || !process.env.DB_SSL_CA_FILE) {
    console.error('Configure DB_HOST, DB_SECRET_ARN and DB_SSL_CA_FILE for the intended AWS database.');
    process.exit(1);
  }
}

const { db } = require('../db');
const { migrateUniversity, verifyUniversitySchema } = require('../university-schema');

async function main() {
  try {
    await migrateUniversity();
    await verifyUniversitySchema();
    console.log('Universities schema is up to date.');
  } catch (error) {
    console.error('Universities schema update failed:', error.message);
    process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

main();
