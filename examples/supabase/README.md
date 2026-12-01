# On Supabase

Two Edge Functions. Deno's fetch speaks HTTP/2, so all three services work from either.

- [`functions/push`](functions/push/index.ts): the server. Your apps register their devices at
  `https://<project>.supabase.co/functions/v1/push/devices` with the user's session; pushes are queued (from your
  code, from SQL, or `POST /push/messages`) and pg_cron calls `/push/tick` every minute to send them.
- [`functions/send`](functions/send/index.ts): the library alone. `{ devices, message }` in, each device's result
  out, nothing kept.

## The server

1. `supabase functions deploy push --no-verify-jwt`
2. The services' secrets, whichever you use, and two of its own:

   ```sh
   supabase secrets set APNS_KEY_ID=… APNS_TEAM_ID=… APNS_BUNDLE_ID=com.example.app APNS_PRIVATE_KEY="$(cat AuthKey_ABC123DEFG.p8)"
   supabase secrets set FCM_SERVICE_ACCOUNT="$(cat service-account.json)"
   supabase secrets set VAPID_PUBLIC_KEY=… VAPID_PRIVATE_KEY=… VAPID_SUBJECT=mailto:you@example.com
   supabase secrets set PUSH_CRON_SECRET="$(openssl rand -hex 32)" PUSH_ADMIN_TOKEN="$(openssl rand -hex 32)"
   ```

3. The tables, made by the function's first request: call the tick once, which answers `{"ok":true,…}`. The clock
   below reads `push_outbox`, and would fail every minute without it, never calling the function that makes it.

   ```sh
   curl -X POST https://<project>.supabase.co/functions/v1/push/tick -H "Authorization: Bearer <PUSH_CRON_SECRET>"
   ```

4. The clock, from the SQL editor (pg_cron and pg_net on), with the address and the cron secret in Vault. The
   `where exists` keeps an idle minute from calling the function at all:

   ```sql
   select vault.create_secret('https://<project>.supabase.co', 'project_url');
   select vault.create_secret('<PUSH_CRON_SECRET>', 'push_cron_secret');

   select cron.schedule('push-tick', '* * * * *', $$
     select net.http_post(
       url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/push/tick',
       headers := jsonb_build_object('Authorization',
         'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'push_cron_secret')),
       timeout_milliseconds := 60000
     )
     where exists (
       select 1 from public.push_outbox
       where sent_at is null and send_after <= (extract(epoch from now()) * 1000)::bigint
     )
   $$);
   ```

The tables are made on the function's first request (step 3's), with row level security on and no policies: the
Data API can't reach them, and only the function's own connection (or `service_role`) reads and writes them.

## Queueing from SQL

The outbox is a table like any other, so a trigger can queue a push in the same transaction as what it is about.
Times are milliseconds and `data` is JSON as text; the default `render` sends its `title` and `body`, and the rest
of it (with `type`) as the data a tap is routed by. Run this once the tables exist (after step 3's call: a trigger
made before them is accepted, and then every insert into it only warns, and queues nothing):

```sql
create or replace function public.push_on_comment() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.push_outbox (id, user_id, type, data, group_key, send_after, expires_at, created_at)
  values (
    gen_random_uuid()::text,
    new.post_author_id::text,
    'comment',
    jsonb_build_object('title', 'New comment', 'body', left(new.body, 120), 'postId', new.post_id)::text,
    'comments:' || new.post_id,                                   -- a burst on one post goes out as one push
    (extract(epoch from now()) * 1000)::bigint,
    (extract(epoch from now() + interval '1 day') * 1000)::bigint,
    (extract(epoch from now()) * 1000)::bigint
  );
  return new;
exception when others then
  -- A push is never worth failing the comment for.
  raise warning 'push_on_comment: %', sqlerrm;
  return new;
end;
$$;

create trigger push_on_comment after insert on public.comments
  for each row execute function public.push_on_comment();
```

`security definer` because the outbox has row level security and no policies: the function runs as its owner, who
made the tables. Add `dedupe_key` (unique) to a row that must be queued once whatever happens, and `message` (a whole
`Message` as JSON text) to send exactly that instead of `data`.

## Sending without the server

1. `supabase functions deploy send --no-verify-jwt`
2. `supabase secrets set SEND_SECRET="$(openssl rand -hex 32)"` and the services' secrets as above.
3. ```sh
   curl https://<project>.supabase.co/functions/v1/send \
     -H "Authorization: Bearer $SEND_SECRET" -H "Content-Type: application/json" \
     -d '{"devices":[{"platform":"fcm","token":"…"}],"message":{"title":"Hello","body":"From your own backend."}}'
   ```
