-- 0006: catalogs.display_name — the filename a library was imported from.
--
-- Most .amc files carry no catalog name. The import used to put the filename in
-- catalogs.name instead, and every export then wrote it into the file. It now
-- lives here, for display only; `name` stays exactly what the file says.
--
-- Older rows cannot be told apart (their `name` may be either), so they keep
-- their name until they are re-imported.

ALTER TABLE catalogs ADD COLUMN display_name TEXT NOT NULL DEFAULT '';

-- A check that found a changed cloud file used to store THAT file's fingerprint
-- as the baseline, so the next check would call it a match and a sync would
-- overwrite it. Drop those baselines; the rows stay "differs" and go through the
-- conflict dialog. Rows already flipped to "match" cannot be told apart.
UPDATE catalogs SET remote_fingerprint = NULL, remote_size = NULL
 WHERE remote_state = 'differs';
