/** Why a person may say they are away from their queues; the ACD's list (services/acd internal/engine types.go AwayReasons). */
export const AWAY_REASONS = ["break", "lunch", "prayer", "meeting", "training", "outbound", "other"] as const;
export type AwayReason = (typeof AWAY_REASONS)[number];
