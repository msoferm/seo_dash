-- The combined structure analysis gets a stage between the keyword map and the site map: for every main
-- service page the system recommends which keywords should compete on it, and the team decides keyword by
-- keyword. Shape: { pages: [{ url, title, items: [{ keyword, impressions, position, page_impressions,
-- best_page, best_position, keep, reason, source }] }], assigned: { "<keyword>": "<service page url>" },
-- confirmed_at: timestamptz | null }. Only a confirmed choice binds the later stages.
alter table structure_ai_analysis add column if not exists service_kws jsonb;
