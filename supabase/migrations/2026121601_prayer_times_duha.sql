ALTER TABLE public.prayer_times
  ADD COLUMN IF NOT EXISTS duha time;

UPDATE public.prayer_times
SET duha = (sunrise + INTERVAL '55 minutes')::time
WHERE sunrise IS NOT NULL
  AND duha IS DISTINCT FROM (sunrise + INTERVAL '55 minutes')::time;
