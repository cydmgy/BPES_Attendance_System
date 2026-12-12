-- Allow Sunday class periods. The session jobs (003, 008) already map Sunday.
ALTER TABLE public.schedules DROP CONSTRAINT IF EXISTS schedules_day_of_week_check;
ALTER TABLE public.schedules ADD CONSTRAINT schedules_day_of_week_check
  CHECK (day_of_week IN ('Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'));
