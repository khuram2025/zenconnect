package semantic

// Match an attended transfer by the physical consult leg within the same tenant.
// Keep private caller fields out of the restricted aggregates query.
const source = `(SELECT raw.tenant_id, raw.trunk_id, raw.call_class, raw.context,
    raw.caller_extension, raw.hangup_cause,
    coalesce(x.call_id::uuid,raw.call_uuid) AS call_uuid,
    coalesce(x.started_at,raw.start_stamp) AS start_stamp,
    coalesce(x.answered_at,raw.answer_stamp) AS answer_stamp,
    coalesce(x.ended_at,raw.end_stamp) AS end_stamp,
    coalesce(x.duration_sec,raw.duration) AS duration,
    coalesce(x.billsec,raw.billsec) AS billsec,
    coalesce(x.destination_number,raw.destination_number) AS destination_number`

const match = `
    FROM cdrs raw
    LEFT JOIN rpt_calls x ON x.tenant_id=raw.tenant_id
        AND x.consult_leg_id=raw.call_uuid AND x.consult_leg_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM cdrs orig WHERE orig.tenant_id=x.tenant_id AND orig.call_uuid::text=x.call_id)
    ) c`

const AggregateCalls = source + match
const DetailCalls = source + `, raw.id, raw.recording_path,
    coalesce(x.caller_id_number,raw.caller_id_number) AS caller_id_number,
    coalesce(x.recording,raw.recording_path IS NOT NULL AND raw.recording_path <> '') AS has_recording` + match
