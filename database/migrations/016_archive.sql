-- 016_archive: students, sections, subjects and rooms are archived instead of deleted. Apply by hand BEFORE deploying code that reads archived_at (Render does not run migrations).
-- Nullable: NULL = active. Safe to re-run. The two functions are the 007 and 008 versions, except that no attendance row is written for an archived student.

ALTER TABLE public.students ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE public.sections ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE public.subjects ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE public.rooms ADD COLUMN IF NOT EXISTS archived_at timestamptz;

CREATE OR REPLACE FUNCTION public.roll_in_students(p_session_id uuid, p_when timestamp with time zone)
 RETURNS TABLE(o_cloned integer, o_excused integer)
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
DECLARE
  v_sess    record;
  v_cloned  integer := 0;
  v_excused integer := 0;
BEGIN
  SELECT cs.id, cs.session_date, s.section_id, s.subject_id, s.room_id, s.start_time
    INTO v_sess
    FROM public.class_sessions cs
    JOIN public.schedules s ON s.id = cs.schedule_id
   WHERE cs.id = p_session_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'roll_in_students: session % not found', p_session_id USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.attendance_logs (session_id, student_id, room_id, rfid_uid, status, device_id, "timestamp")
  SELECT v_sess.id, st.id, v_sess.room_id, st.rfid_uid, 'excused', 'SYSTEM', p_when
    FROM public.students st
   WHERE st.section_id = v_sess.section_id
     AND st.archived_at IS NULL
     AND EXISTS (
           SELECT 1 FROM public.leave_requests lr
            WHERE lr.student_id = st.id
              AND lr.leave_date = v_sess.session_date
              AND lr.status = 'approved'
              AND (lr.subject_id IS NULL OR lr.subject_id = v_sess.subject_id)
              AND (lr.leave_type = 'whole_day'
                   OR (lr.leave_type = 'half_day_am' AND v_sess.start_time <  TIME '12:00')
                   OR (lr.leave_type = 'half_day_pm' AND v_sess.start_time >= TIME '12:00')))
  ON CONFLICT (session_id, student_id) WHERE session_id IS NOT NULL DO NOTHING;
  GET DIAGNOSTICS v_excused = ROW_COUNT;

  INSERT INTO public.attendance_logs (session_id, student_id, room_id, rfid_uid, status, device_id, "timestamp")
  SELECT v_sess.id, st.id, v_sess.room_id, st.rfid_uid, 'present', 'SYSTEM', p_when
    FROM public.daily_presence dp
    JOIN public.students st ON st.id = dp.student_id
   WHERE dp.attendance_date = v_sess.session_date
     AND dp.is_present
     AND st.section_id = v_sess.section_id
     AND st.archived_at IS NULL
  ON CONFLICT (session_id, student_id) WHERE session_id IS NOT NULL DO NOTHING;
  GET DIAGNOSTICS v_cloned = ROW_COUNT;

  RETURN QUERY SELECT v_cloned, v_excused;
END;
$function$;

CREATE OR REPLACE FUNCTION public.close_ended_sessions(p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_local timestamp := p_now AT TIME ZONE 'Asia/Manila';
  v_rec   record;
  v_n     integer := 0;
BEGIN
  FOR v_rec IN
    SELECT cs.id, cs.status, s.section_id, s.room_id,
           ((cs.session_date + s.start_time) AT TIME ZONE 'Asia/Manila') AS starts_at,
           ((cs.session_date + s.end_time)   AT TIME ZONE 'Asia/Manila') AS ends_at
      FROM public.class_sessions cs
      JOIN public.schedules s ON s.id = cs.schedule_id
     WHERE cs.status NOT IN ('closed', 'cancelled')
       AND (cs.session_date + s.end_time) <= v_local
       AND NOT EXISTS (SELECT 1 FROM public.no_class_days n WHERE n.day = cs.session_date)
     ORDER BY cs.id
       FOR UPDATE OF cs SKIP LOCKED
  LOOP
    IF v_rec.status = 'pending' THEN
      PERFORM public.roll_in_students(v_rec.id, v_rec.starts_at);
    ELSIF v_rec.status IN ('ongoing', 'substituted') THEN
      INSERT INTO public.attendance_logs (session_id, student_id, room_id, rfid_uid, status, device_id, "timestamp")
      SELECT v_rec.id, st.id, v_rec.room_id, st.rfid_uid, 'absent', 'SYSTEM', v_rec.ends_at
        FROM public.students st
       WHERE st.section_id = v_rec.section_id
         AND st.archived_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM public.attendance_logs al
                          WHERE al.session_id = v_rec.id AND al.student_id = st.id)
      ON CONFLICT (session_id, student_id) WHERE session_id IS NOT NULL DO NOTHING;
    END IF;
    UPDATE public.class_sessions cs SET status = 'closed' WHERE cs.id = v_rec.id;
    v_n := v_n + 1;
  END LOOP;
  RETURN v_n;
END;
$$;
