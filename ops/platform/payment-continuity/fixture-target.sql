DO $$
BEGIN
  IF current_database() <> 'p606_payment_rehearsal'
     OR inet_server_addr() IS DISTINCT FROM '127.0.0.1'::inet THEN
    RAISE EXCEPTION 'Payment continuity schema requires the owned loopback fixture';
  END IF;
END
$$;
