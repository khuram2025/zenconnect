-- 073: queue targets (build plan P1-10).
--
-- acd_queues.sla_seconds stays the threshold ("answered within 20 s"). Two optional targets join it:
--   service_level_goal_pct  share of contacts to answer within sla_seconds (e.g. 80.00)
--   abandon_limit_pct       most callers who may hang up waiting, short abandons left out (e.g. 5.00)
-- NULL = no target set. Consoles then show 80% as a labelled reference only, never as the queue's goal
-- (owner decision 2026-12-09). A goal on a queue with sla_seconds = 0 is stored but not judged.
-- The ACD judges today's figures against them once 10 contacts have counted and publishes
-- zc.<tid>.queue.below_target / queue.on_target when a queue crosses either way.
-- Same column name as the 2026-12-09 review proposal, so that proposal applies cleanly on top.

ALTER TABLE acd_queues
  ADD COLUMN IF NOT EXISTS service_level_goal_pct numeric(5,2)
    CHECK (service_level_goal_pct IS NULL OR (service_level_goal_pct > 0 AND service_level_goal_pct <= 100)),
  ADD COLUMN IF NOT EXISTS abandon_limit_pct numeric(5,2)
    CHECK (abandon_limit_pct IS NULL OR (abandon_limit_pct >= 0 AND abandon_limit_pct <= 100));

COMMENT ON COLUMN acd_queues.service_level_goal_pct IS
  'Target % of contacts answered within sla_seconds; NULL = no goal (consoles show 80% as a reference only)';
COMMENT ON COLUMN acd_queues.abandon_limit_pct IS
  'Most % of contacts abandoned while waiting (short abandons excluded); NULL = no limit';

-- Reports draw the targets next to the measured figures.
GRANT SELECT (service_level_goal_pct, abandon_limit_pct) ON acd_queues TO zen_report_reader;
