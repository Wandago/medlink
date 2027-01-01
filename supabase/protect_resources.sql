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

-- Site images are rendered through the app. Built-in images remain available.
update storage.buckets set public = false where id = 'site-media';
drop policy if exists "site-media: admins list" on storage.objects;
drop policy if exists "site-media: admins replace" on storage.objects;
drop policy if exists "site-media: admins delete" on storage.objects;
drop policy if exists "site-media originals: no client reads" on storage.objects;
create policy "site-media originals: no client reads" on storage.objects as restrictive
  for select to anon, authenticated using (bucket_id <> 'site-media');
drop policy if exists "site-media originals: no client updates" on storage.objects;
create policy "site-media originals: no client updates" on storage.objects as restrictive
  for update to anon, authenticated using (bucket_id <> 'site-media') with check (bucket_id <> 'site-media');
drop policy if exists "site-media originals: no client deletes" on storage.objects;
create policy "site-media originals: no client deletes" on storage.objects as restrictive
  for delete to anon, authenticated using (bucket_id <> 'site-media');
notify pgrst, 'reload schema';


-- Personal chat images and timetables stay in private storage.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('private-images', 'private-images', false, 8388608, array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists "private images: own uploads" on storage.objects;
create policy "private images: own uploads" on storage.objects for insert to authenticated
  with check (bucket_id = 'private-images' and (storage.foldername(name))[1] = public.requesting_user_id() and public.is_active_user());
drop policy if exists "private images: no client reads" on storage.objects;
create policy "private images: no client reads" on storage.objects as restrictive for select to anon, authenticated using (bucket_id <> 'private-images');
drop policy if exists "private images: no client updates" on storage.objects;
create policy "private images: no client updates" on storage.objects as restrictive for update to anon, authenticated using (bucket_id <> 'private-images') with check (bucket_id <> 'private-images');
drop policy if exists "private images: no client deletes" on storage.objects;
create policy "private images: no client deletes" on storage.objects as restrictive for delete to anon, authenticated using (bucket_id <> 'private-images');

-- Limit resource uploads to active students.
drop policy if exists "resources bucket: upload into own folder" on storage.objects;
create policy "resources bucket: upload into own folder" on storage.objects for insert to authenticated
  with check (bucket_id = 'resources' and (storage.foldername(name))[1] = public.requesting_user_id() and public.is_active_user());
notify pgrst, 'reload schema';
