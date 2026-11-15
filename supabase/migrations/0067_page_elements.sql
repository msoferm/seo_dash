-- What a page contains beyond its text: downloadable files, headings (H2/H3), forms, videos, internal links.
-- Filled by the site scan; read by the structure analysis so it doesn't recommend adding what already exists.
alter table pages add column if not exists page_elements jsonb;
