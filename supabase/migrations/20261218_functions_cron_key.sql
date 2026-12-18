-- 18.12.26: handler-weekly / payment-agent / weekly-report no longer run on the public anon key.
-- Machine callers must send x-cron-key = function secret FUNCTIONS_CRON_KEY (see
-- supabase/functions/_shared/caller-auth.ts). This file switches the pg_cron job of handler-weekly
-- to send that header; the two GitHub workflows read it from the repo secret FUNCTIONS_CRON_KEY.
--
-- ⚠️ Not run on production automatically — run by hand, BEFORE deploying the new functions
--    (the old function ignores the extra header, so running it early breaks nothing).
--
-- ⚠️ Before running: the secret must be in Vault (once, by hand — never written to this file or git),
--    with exactly the same value as the function secret FUNCTIONS_CRON_KEY:
--      select vault.create_secret('<the key>', 'functions_cron_key', 'x-cron-key for handler-weekly / payment-agent / weekly-report');

do $$
begin
  if not exists (select 1 from vault.decrypted_secrets where name = 'functions_cron_key') then
    raise exception 'missing Vault secret functions_cron_key — see the header of this file';
  end if;
  if not exists (select 1 from cron.job where jobname = 'handler-weekly-sunday') then
    raise exception 'cron job handler-weekly-sunday not found';
  end if;
end $$;

-- Only the command changes; the schedule stays whatever it is in prod.
-- Authorization (anon) stays because the gateway keeps verify_jwt = true; the key is read from
-- Vault on every run, so it never appears in cron.job.
select cron.alter_job(
  job_id  := (select jobid from cron.job where jobname = 'handler-weekly-sunday'),
  command := $cmd$
  select net.http_post(
    url := 'https://kwmldvcsucbuvsjsiuaq.supabase.co/functions/v1/handler-weekly',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imt3bWxkdmNzdWNidXZzanNpdWFxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzg1OTE3ODYsImV4cCI6MjA5NDE2Nzc4Nn0.5_gKgNR6PCz3iWV0aMSWWoIpCPagKBO4LM7KwQuIFr8',
      'x-cron-key', (select decrypted_secret from vault.decrypted_secrets where name = 'functions_cron_key')
    ),
    timeout_milliseconds := 55000
  ) as request_id;
  $cmd$
);
