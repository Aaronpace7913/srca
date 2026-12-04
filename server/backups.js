// Thin RDS snapshot adapter used by Staff admin to show backup health and request manual snapshots.
const { RDSClient, CreateDBSnapshotCommand, paginateDescribeDBSnapshots } = require('@aws-sdk/client-rds');

const instance = process.env.RDS_BACKUP_DB_INSTANCE;
const region = process.env.RDS_BACKUP_REGION;
const client = instance && region ? new RDSClient({ region }) : null;
const prefix = 'srca-manual-';

async function status() {
  // Scan available snapshots to find the newest usable backup and latest app-created manual snapshot.
  if (!client) return { configured: false };

  let lastBackup = null;
  let manual = null;
  for await (const page of paginateDescribeDBSnapshots({ client }, { DBInstanceIdentifier: instance })) {
    for (const snapshot of page.DBSnapshots || []) {
      const createdAt = snapshot.SnapshotCreateTime?.toISOString();
      if ((snapshot.SnapshotType === 'automated' || snapshot.SnapshotType === 'manual') &&
          snapshot.Status === 'available' && createdAt &&
          (!lastBackup || createdAt > lastBackup)) {
        lastBackup = createdAt;
      }
      const id = snapshot.DBSnapshotIdentifier;
      if (snapshot.SnapshotType === 'manual' && id?.startsWith(prefix) && (!manual || id > manual.id)) {
        manual = { id, status: snapshot.Status };
      }
    }
  }
  return { configured: true, lastBackup, manual };
}

// The name is shared across app instances for the same minute, so duplicate requests
// in that minute cannot create multiple snapshots.
const manualId = () => prefix + new Date().toISOString().slice(0, 16).replace(/[^0-9]/g, '');

async function create(id) {
  // Start one manual snapshot; the caller supplies the collision-resistant, minute-based ID.
  const { DBSnapshot } = await client.send(new CreateDBSnapshotCommand({
    DBInstanceIdentifier: instance,
    DBSnapshotIdentifier: id,
  }));
  return { id, status: DBSnapshot?.Status || 'creating' };
}

module.exports = { status, manualId, create };
