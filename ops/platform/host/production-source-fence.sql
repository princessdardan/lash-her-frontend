-- Frontend production Neon only. Use the reviewed direct TLS session as the
-- database owner after historical ingress is closed and payment intake is safe.
-- Keep the original ACL and grant options in the private rollback receipt.
\set ON_ERROR_STOP on
BEGIN;
SELECT set_config('lash.p600_transfer_login', :'transfer_login', true);
DO $$
DECLARE
  transfer_login text := current_setting('lash.p600_transfer_login');
BEGIN
  IF current_database() <> 'neondb'
      OR (SELECT oid FROM pg_database WHERE datname = current_database()) <> 16391
      OR current_setting('server_version_num')::int / 10000 <> 17
      OR NOT coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false)
      OR pg_is_in_recovery() OR transfer_login = session_user
      OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = transfer_login AND rolcanlogin AND NOT rolsuper) THEN
    RAISE EXCEPTION 'Expected production Neon and a separate reviewed transfer login';
  END IF;
END $$;
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'transfer_login') \gexec
SELECT format('REVOKE CONNECT ON DATABASE %I FROM %s', d.datname,
              CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(r.rolname) END)
FROM pg_database d
CROSS JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a
LEFT JOIN pg_roles r ON r.oid = a.grantee
WHERE d.datname = current_database() AND a.privilege_type = 'CONNECT'
  AND (a.grantee = 0 OR r.rolname <> :'transfer_login')
GROUP BY d.datname, a.grantee, r.rolname
ORDER BY a.grantee DESC
\gexec
COMMIT;
