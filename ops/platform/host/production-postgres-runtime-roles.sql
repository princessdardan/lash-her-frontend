-- Run as postgres on the reviewed production host after the held copy/migrations.
-- Use provisioned SCRAM verifiers from the protected operator configuration.
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
  IF current_database() <> 'postgres' OR session_user <> 'postgres'
      OR (SELECT system_identifier FROM pg_control_system()) <> 7711592703488815152
      OR current_setting('ssl') <> 'on' OR pg_is_in_recovery()
      OR EXISTS (SELECT FROM pg_roles WHERE rolcanlogin
                 AND rolname ~ '^lash_her_(frontend|course|community)_production_migration$')
      OR (SELECT count(*) FROM pg_authid WHERE NOT rolcanlogin
          AND rolname ~ '^lash_her_(frontend|course|community)_production_runtime$'
          AND rolpassword LIKE 'SCRAM-SHA-256$%') <> 3 THEN
    RAISE EXCEPTION 'Expected held and provisioned runtime roles on the production cluster';
  END IF;
END $$;
ALTER ROLE lash_her_frontend_production_runtime LOGIN CONNECTION LIMIT 8;
ALTER ROLE lash_her_course_production_runtime LOGIN CONNECTION LIMIT 12;
ALTER ROLE lash_her_community_production_runtime LOGIN CONNECTION LIMIT 8;
COMMIT;
