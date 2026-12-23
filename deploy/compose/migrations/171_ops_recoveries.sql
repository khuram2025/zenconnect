-- Restores from a backup, written down with the time they took (docs/runbooks/backup-restore.md, section 4):
-- zenctl reports a real restore, or a full drill on a spare server, in the same way as backups and monthly drills.
ALTER TABLE ops_backup_runs DROP CONSTRAINT ops_backup_runs_kind_check;
ALTER TABLE ops_backup_runs ADD CONSTRAINT ops_backup_runs_kind_check CHECK (kind IN ('backup', 'restore_test', 'takeover', 'restore'));
