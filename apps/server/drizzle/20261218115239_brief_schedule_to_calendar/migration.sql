-- The Brief's router moved under the Calendario module: a stored schedule that runs `brief.refresh` follows it.
UPDATE `job_schedules` SET `action` = 'calendar.brief.refresh' WHERE `action` = 'brief.refresh';
