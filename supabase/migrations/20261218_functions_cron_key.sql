-- 18.12.26: handler-weekly / payment-agent / weekly-report no longer run on the public anon key.
-- Machine callers must send x-cron-key = function secret FUNCTIONS_CRON_KEY (see
-- supabase/functions/_shared/caller-auth.ts). This file switches the two pg_cron jobs that call
-- them to send that header; the two GitHub workflows read it from the repo secret FUNCTIONS_CRON_KEY.
--
-- Jobs in prod (read 18.12.26): payment-agent-hourly (0 * * * *), handler-weekly-sunday (0 5 * * 0),
-- both with only an anon Authorization header and no timeout_milliseconds. invoices-sync-15min already
-- uses its own Vault key and is NOT touched. No pg_cron job calls weekly-report (GitHub Actions only).
--
-- Only the command changes: schedule, active flag and the pg_net default timeout stay as they are
-- (no timeout_milliseconds was set before, none is set now). Idempotent: re-running writes the same
-- command again. Fails (and changes nothing — one transaction) if the Vault key or a job is missing.
--
-- ⚠️ Not run on production automatically — run by hand, BEFORE deploying the new functions
--    (the old functions ignore the extra header, so running it early breaks nothing).
--
-- ⚠️ Before running: the secret must be in Vault (once, by hand — never written to this file or git),
--    with exactly the same value as the function secret FUNCTIONS_CRON_KEY:
--      select vault.create_secret('<the key>', 'functions_cron_key', 'x-cron-key for handler-weekly / payment-agent / weekly-report');

begin;

do $$
declare
  j text;
begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'functions_cron_key') then
    raise exception 'missing Vault secret functions_cron_key — see the header of this file';
  end if;
  foreach j in array array['payment-agent-hourly', 'handler-weekly-sunday'] loop
    if (select count(*) from cron.job where jobname = j) <> 1 then
      raise exception 'expected exactly one cron job named %, found %', j, (select count(*) from cron.job where jobname = j);
    end if;
  end loop;
end $$;

-- Authorization (anon) stays because the gateway keeps verify_jwt = true; the key is read from
-- Vault on every run, so its value never appears in cron.job.
select cron.alter_job(
  job_id  := (select jobid from cron.job where jobname = 'payment-agent-hourly'),
  command := $cmd$
  select net.http_post(
    url := 'https://kwmldvcsucbuvsjsiuaq.supabase.co/functions/v1/payment-agent',
    headers := jsonb_build_object(
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt3bWxkdmNzdWNidXZzanNpdWFxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg1OTE3ODYsImV4cCI6MjA5NDE2Nzc4Nn0.5_gKgNR6PCz3iWV0aMSWWoIpCPagKBO4LM7KwQuIFr8',
      'x-cron-key', (select decrypted_secret from vault.decrypted_secrets where name = 'functions_cron_key')
    )
  ) as request_id;
  $cmd$
);

select cron.alter_job(
  job_id  := (select jobid from cron.job where jobname = 'handler-weekly-sunday'),
  command := $cmd$
  select net.http_post(
    url := 'https://kwmldvcsucbuvsjsiuaq.supabase.co/functions/v1/handler-weekly',
    headers := jsonb_build_object(
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt3bWxkdmNzdWNidXZzanNpdWFxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg1OTE3ODYsImV4cCI6MjA5NDE2Nzc4Nn0.5_gKgNR6PCz3iWV0aMSWWoIpCPagKBO4LM7KwQuIFr8',
      'x-cron-key', (select decrypted_secret from vault.decrypted_secrets where name = 'functions_cron_key')
    )
  ) as request_id;
  $cmd$
);

commit;

-- Verify (no secret printed):
--   select jobname, schedule, active, command like '%functions_cron_key%' as sends_key from cron.job order by jobid;
