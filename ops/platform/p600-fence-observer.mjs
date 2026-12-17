// This reads from the operator's retained source session. It acquires no lock,
// opens no connection and makes no state change. Start a fresh read-only,
// repeatable-read transaction on the session after the reviewed fence.
import { FRONTEND_MIGRATION_LOCK } from "./frontend-migration.mjs";

const FENCE_STATE = `
  WITH source AS (
    SELECT oid, datname, datallowconn, datdba FROM pg_catalog.pg_database
    WHERE datname = current_database()
  )
  SELECT jsonb_build_object(
    'observedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'database', source.datname, 'databaseOid', source.oid::text,
    'systemIdentifier', physical.system_identifier::text,
    'serverMajor', current_setting('server_version_num')::int / 10000,
    'allowConnections', source.datallowconn, 'observerPid', observer.pid,
    'observerRoleOid', observer.usesysid::text,
    'observerStartedAt', to_char(observer.backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'transactionStartedAt', to_char(observer.xact_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'readOnly', current_setting('transaction_read_only') = 'on'
      AND current_setting('transaction_isolation') = 'repeatable read',
    'migrationLockHeld', EXISTS (
      SELECT FROM pg_catalog.pg_locks
      WHERE locktype = 'advisory' AND pid = observer.pid AND database = source.oid
        AND classid = ((hashtext($1)::bigint >> 32) & 4294967295)::oid
        AND objid = (hashtext($1)::bigint & 4294967295)::oid
        AND objsubid = 1 AND mode = 'ExclusiveLock' AND granted
    ),
    'otherBackends', (SELECT count(*) FROM pg_catalog.pg_stat_activity
      WHERE datid = source.oid AND pid <> observer.pid),
    'preparedTransactions', (SELECT count(*) FROM pg_catalog.pg_prepared_xacts WHERE database = source.datname),
    'enabledSubscriptions', (SELECT count(*) FROM pg_catalog.pg_subscription WHERE subdbid = source.oid AND subenabled),
    'maintenanceAdminOids', (
      SELECT coalesce(jsonb_agg(role.oid::text ORDER BY role.oid), '[]'::jsonb)
      FROM pg_catalog.pg_roles AS role
      WHERE role.rolcanlogin AND (
        role.rolsuper OR pg_has_role(role.oid, source.datdba, 'MEMBER') OR EXISTS (
          SELECT FROM pg_catalog.pg_auth_members AS grant_path
          WHERE grant_path.admin_option AND pg_has_role(role.oid, grant_path.member, 'MEMBER')
            AND pg_has_role(grant_path.roleid, source.datdba, 'MEMBER')
        )
      )
    ),
    'admission', jsonb_build_object(
      'environment', policy.environment, 'targetSha256', policy.target_sha256,
      'epoch', policy.epoch::text, 'newWork', policy.new_work, 'recovery', policy.recovery,
      'active', (SELECT count(*) FROM frontend_admission.operations WHERE state = 'active'),
      'uncertain', (SELECT count(*) FROM frontend_admission.operations WHERE state = 'uncertain')
    )
  ) AS state
  FROM source
  CROSS JOIN pg_catalog.pg_control_system() AS physical
  JOIN pg_catalog.pg_stat_activity AS observer ON observer.pid = pg_backend_pid() AND observer.datid = source.oid
  CROSS JOIN frontend_admission.control AS policy
  WHERE policy.singleton AND NOT pg_catalog.pg_is_in_recovery()
`;

export async function readP600FenceState(client) {
  const { rows } = await client.query(FENCE_STATE, [FRONTEND_MIGRATION_LOCK]);
  if (rows.length !== 1 || rows[0].state?.readOnly !== true) throw new Error("P600_FENCE_OBSERVATION_REFUSED");
  return rows[0].state;
}

// Read back the committed fence using a fresh maintenance session in postgres.
// Pass the independently reviewed source database name as data, never as SQL.
const MAINTENANCE_STATE = `
  SELECT jsonb_build_object(
    'database', current_database(), 'sourceDatabase', source.datname,
    'databaseOid', source.oid::text, 'systemIdentifier', physical.system_identifier::text,
    'pid', pg_backend_pid(), 'roleOid', (session_user::regrole::oid)::text,
    'observedAt', to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'allowConnections', source.datallowconn, 'readOnly', current_setting('transaction_read_only') = 'on',
    'otherBackends', (SELECT count(*) FROM pg_catalog.pg_stat_activity
      WHERE datid = source.oid AND pid <> $2),
    'preparedTransactions', (SELECT count(*) FROM pg_catalog.pg_prepared_xacts WHERE database = source.datname)
  ) AS state
  FROM pg_catalog.pg_database AS source
  CROSS JOIN pg_catalog.pg_control_system() AS physical
  WHERE source.datname = $1 AND current_database() = 'postgres' AND NOT pg_catalog.pg_is_in_recovery()
`;

export async function readP600MaintenanceState(client, sourceDatabase, retainedObserverPid) {
  if (!Number.isInteger(retainedObserverPid) || retainedObserverPid < 1) throw new Error("P600_FENCE_OBSERVATION_REFUSED");
  const { rows } = await client.query(MAINTENANCE_STATE, [sourceDatabase, retainedObserverPid]);
  if (rows.length !== 1 || rows[0].state?.readOnly !== true) throw new Error("P600_FENCE_OBSERVATION_REFUSED");
  return rows[0].state;
}
