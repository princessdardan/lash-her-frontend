import { createRestrictedPaymentProcessor } from "./processor.mjs";
import { createRelatedSquareResolver } from "./related-events.mjs";
import { createSquareReadAdapter } from "./square-reader.mjs";

export async function createSquareSettlementWorker({ pool, ...squareBinding }) {
  const { rows: [scope] } = await pool.query(`
    SELECT current_user='lash_her_square_prod_processor' AS processor_role,
      EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname=session_user AND rolcanlogin
        AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)) AS restricted_login,
      NOT has_schema_privilege(session_user,'public','CREATE') AS login_public_ddl_denied,
      NOT has_schema_privilege(current_user,'public','CREATE') AS role_public_ddl_denied,
      has_function_privilege(current_user,'payment_continuity.project_capture(text,text,uuid)','EXECUTE') AS projection_allowed,
      has_function_privilege(current_user,'payment_continuity.project_refund(text,text,uuid)','EXECUTE') AS refund_projection_allowed,
      NOT has_any_column_privilege(session_user,'public.checkout_orders','UPDATE') AS login_checkout_write_denied,
      NOT has_any_column_privilege(current_user,'public.checkout_orders','UPDATE') AS role_checkout_write_denied,
      NOT has_any_column_privilege(session_user,'public.product_order_refunds','UPDATE') AS login_refund_write_denied,
      NOT has_any_column_privilege(current_user,'public.product_order_refunds','UPDATE') AS role_refund_write_denied,
      NOT has_any_column_privilege(session_user,'payment_continuity.approvals','INSERT,UPDATE') AS login_approvals_write_denied,
      NOT has_any_column_privilege(current_user,'payment_continuity.approvals','INSERT,UPDATE') AS role_approvals_write_denied
  `);
  if (!scope || Object.values(scope).some((allowed) => allowed !== true)) {
    throw new Error("Square settlement worker database scope refused");
  }
  const provider = await createSquareReadAdapter(squareBinding);
  const projection = (sql) => async (client, approval, claim) => {
    const { rows: [result] } = await client.query(sql, [approval.operation_id, claim.eventId, claim.token]);
    return result?.projected === true;
  };
  const projectRefund = projection("SELECT payment_continuity.project_refund($1,$2,$3) AS projected");
  return createRestrictedPaymentProcessor({
    pool,
    observe: provider.observe,
    resolveRelated: createRelatedSquareResolver({ pool, ...provider }),
    applyCapture: projection("SELECT payment_continuity.project_capture($1,$2,$3) AS projected"),
    applyRefund: (approval, claim) => projectRefund(claim.client, approval, claim),
  });
}
