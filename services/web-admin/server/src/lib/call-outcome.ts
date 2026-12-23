/**
 * The one definition of an answered call (migration 148, rpt_call_outcome): a person took it (an extension or an
 * agent, or the other party of a call we placed), or an AI agent did. cdrs.answer_stamp is not that: the phone
 * system also "answers" to play a menu, a message, queue music or voicemail. Every screen that counts answered
 * calls uses this, so their totals agree with each other and with services/reporting.
 *
 * Menu only: the caller reached the phone menu or a recorded message and nobody else. Those calls are counted on
 * their own, as neither answered nor missed, and answer rates leave them out: answered / (calls - menu only).
 */

/**
 * `outcome` (destination, extension, queue_id, answered, answered_at, talk_seconds) for each call record `c`.
 * Reads the outcome reporting stored (109) while it still matches the call record, else works it out. An older
 * call record without the caller's extension is always worked out, with the caller number in its place.
 */
export const OUTCOME_JOIN = `
  LEFT JOIN rpt_call_outcomes oc ON oc.tenant_id = c.tenant_id AND oc.call_uuid = c.call_uuid
        AND oc.in_raw IS NOT DISTINCT FROM c.destination_number AND oc.in_caller IS NOT DISTINCT FROM c.caller_extension
        AND oc.in_answer IS NOT DISTINCT FROM c.answer_stamp AND oc.in_end IS NOT DISTINCT FROM c.end_stamp
        AND oc.in_bill IS NOT DISTINCT FROM c.billsec
        AND (c.caller_extension IS NOT NULL OR coalesce(c.caller_id_number, '') !~ '^[0-9]{2,8}$')
  LEFT JOIN LATERAL (
    SELECT oc.destination, oc.extension, oc.queue_id, oc.answered, oc.answered_at, oc.talk_seconds WHERE oc.call_uuid IS NOT NULL
    UNION ALL
    SELECT * FROM rpt_call_outcome(c.tenant_id, c.call_uuid::text, c.destination_number,
      coalesce(c.caller_extension, c.caller_id_number), c.answer_stamp, c.end_stamp, c.billsec) WHERE oc.call_uuid IS NULL
  ) outcome ON true`;

/** True for a call record `c` (joined with OUTCOME_JOIN) that only reached the menu. */
export const MENU_ONLY = "rpt_call_menu_only(c.destination_number, c.answer_stamp, outcome.answered, outcome.queue_id)";

/** Answered calls as a share of the calls a person or an AI agent could take, in whole percent; null without any. */
export function answerRate(calls: number, answered: number, menuOnly: number): number | null {
  const base = calls - menuOnly;
  return base > 0 ? Math.round((100 * answered) / base) : null;
}
