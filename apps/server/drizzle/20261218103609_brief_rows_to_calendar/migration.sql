-- The Brief is the Calendario specialist's "what to do today": one thread, one writer. Rows already written as
-- `brief` move over; a (writer, dedupe_key) clash cannot happen (day keys versus event keys) but is skipped anyway.
UPDATE OR IGNORE `agent_results` SET `writer` = 'calendar' WHERE `writer` = 'brief';
