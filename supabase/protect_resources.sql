-- Run in Supabase SQL Editor before deploying the protected reader.
-- Existing resources remain in place. This disables public access to originals.
update storage.buckets set public = false where id = 'resources';

drop policy if exists "resources bucket: owners and staff see files" on storage.objects;
drop policy if exists "resources bucket: delete own files" on storage.objects;
drop policy if exists "resources bucket: staff delete" on storage.objects;

-- Deny direct browser reads even if another permissive storage policy exists.
drop policy if exists "resources originals: no client reads" on storage.objects;
create policy "resources originals: no client reads" on storage.objects as restrictive
  for select to anon, authenticated using (bucket_id <> 'resources');
drop policy if exists "resources originals: no client deletes" on storage.objects;
create policy "resources originals: no client deletes" on storage.objects as restrictive
  for delete to anon, authenticated using (bucket_id <> 'resources');
drop policy if exists "resources originals: no client updates" on storage.objects;
create policy "resources originals: no client updates" on storage.objects as restrictive
  for update to anon, authenticated using (bucket_id <> 'resources') with check (bucket_id <> 'resources');
-- The existing upload policy permits active users to insert into their own folder.
notify pgrst, 'reload schema';
