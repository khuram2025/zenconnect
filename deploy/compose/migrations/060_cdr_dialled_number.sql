-- Use the first reported destination for dialled-number fields and keep the
-- original CDR unchanged. Read only the matching tenant's routing facts.
GRANT SELECT (tenant_id, call_id, destination_number, answered_by_extension) ON rpt_calls TO zen_cdr_export;

CREATE OR REPLACE FUNCTION cdr_export_facts(c cdrs) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public
AS $$
DECLARE
  cj jsonb := to_jsonb(c);   -- billing_code (049) is read from here when that migration is applied
  v_src text := coalesce(c.caller_extension, c.caller_id_number);
  v_dst text := c.destination_number;
  src_kind text; dst_kind text; src_name text; dst_name text;
  v_final_ext text; v_final_name text; v_trunk text; ch record; v_missed text[];
  v_dialled text; v_answered text;
BEGIN
  SELECT nullif(r.destination_number,''), nullif(r.answered_by_extension,'')
    INTO v_dialled, v_answered FROM rpt_calls r
    WHERE r.tenant_id=c.tenant_id AND r.call_id=c.call_uuid::text;
  -- Internal FreeSWITCH transfers change the destination to a routing label.
  IF v_dialled IS NOT NULL AND v_dst ~ '^(zc_|zxd_[0-9]+$|zx_cause$)' THEN
    v_dst := v_dialled;
  END IF;
  -- source: an extension of this company, else the outside caller
  SELECT 'extension', s.display_name INTO src_kind, src_name FROM sip_subscribers s WHERE s.username = v_src;
  IF src_kind IS NULL THEN
    src_kind := 'external'; v_src := c.caller_id_number;
  END IF;
  -- destination
  IF c.direction = 'outbound' OR c.trunk_id IS NOT NULL AND c.direction IS DISTINCT FROM 'inbound' THEN
    dst_kind := 'external'; v_dst := coalesce(c.dialed_e164, c.destination_number);
  ELSIF c.route_tag='voicemail' THEN
    dst_kind := 'voicemail';
    SELECT s.display_name INTO dst_name FROM sip_subscribers s WHERE s.username=v_dst;
  ELSIF c.route_tag IN ('conference_member','conference_moderator') THEN
    dst_kind := 'conference';
  ELSIF EXISTS (SELECT 1 FROM sip_subscribers s WHERE s.username = v_dst) THEN
    SELECT 'extension', s.display_name INTO dst_kind, dst_name FROM sip_subscribers s WHERE s.username = v_dst;
  ELSIF EXISTS (SELECT 1 FROM ivr_numbers n WHERE n.number = v_dst) THEN
    SELECT 'ivr', n.name INTO dst_kind, dst_name FROM ivr_numbers n WHERE n.number = v_dst;
  ELSIF EXISTS (SELECT 1 FROM acd_queues q WHERE q.number = v_dst) THEN
    SELECT 'queue', coalesce(q.display_name, q.name) INTO dst_kind, dst_name FROM acd_queues q WHERE q.number = v_dst;
  ELSIF EXISTS (SELECT 1 FROM ring_groups g WHERE g.number = v_dst) THEN
    SELECT 'ring_group', g.name INTO dst_kind, dst_name FROM ring_groups g WHERE g.number = v_dst;
  ELSIF EXISTS (SELECT 1 FROM csat_surveys s WHERE s.transfer_alias = v_dst) THEN
    dst_kind := 'ivr'; dst_name := 'CSAT survey';
  ELSIF v_dst ~ '^80[0-9]{2}$' THEN
    dst_kind := 'queue';
  ELSIF v_dst ~ '^\*9[89]' THEN
    dst_kind := 'voicemail';
  ELSIF v_dst ~ '^30[0-9]{2}$' THEN
    dst_kind := 'conference';
  ELSIF v_dst ~ '^(\*70|70[0-9]{2})$' THEN
    dst_kind := 'park';
  ELSIF c.direction = 'inbound' THEN
    dst_kind := 'other';  -- a DID that went to a rule, an IVR by DID, a group...
  ELSE
    dst_kind := 'other';
  END IF;
  -- who finally talked: the ACD agent who answered this call, else the extension dialled when it answered
  SELECT s.username, s.display_name INTO v_final_ext, v_final_name
    FROM acd_contacts k JOIN acd_agents a ON a.id = k.agent_id JOIN sip_subscribers s ON s.id = a.sip_subscriber_id
   WHERE k.call_id = c.call_uuid::text AND k.answered_at IS NOT NULL
   ORDER BY k.answered_at DESC LIMIT 1;
  IF v_final_ext IS NULL AND v_answered IS NOT NULL AND c.answer_stamp IS NOT NULL THEN
    SELECT s.username,s.display_name INTO v_final_ext,v_final_name FROM sip_subscribers s WHERE s.username=v_answered;
  END IF;
  IF v_final_ext IS NULL AND c.answer_stamp IS NOT NULL AND dst_kind = 'extension' THEN
    v_final_ext := v_dst; v_final_name := dst_name;
  END IF;
  -- agents offered the queue call who did not take it (rpt_offers, 013); answered_elsewhere = ring-all round lost
  SELECT array_agg(DISTINCT o.extension ORDER BY o.extension) INTO v_missed
    FROM rpt_offers o
   WHERE o.call_id = c.call_uuid::text AND o.result = 'failed' AND coalesce(o.cause, '') <> 'answered_elsewhere'
     AND o.extension IS NOT NULL;
  SELECT t.name INTO v_trunk FROM sip_trunks t WHERE t.id = c.trunk_id;
  SELECT cc.cost, cc.currency, cc.rate_prefix, r.per_minute, coalesce(r.description, rt.name) AS rate_name
    INTO ch
    FROM call_charges cc LEFT JOIN rates r ON r.id = cc.rate_id LEFT JOIN rate_tables rt ON rt.id = cc.rate_table_id
   WHERE cc.cdr_id = c.id;
  RETURN jsonb_build_object(
    'cdr_id', c.id, 'call_id', c.call_uuid, 'direction', c.direction,
    'start', c.start_stamp, 'answer', c.answer_stamp, 'end', c.end_stamp,
    'duration', c.duration, 'billsec', c.billsec, 'hangup_cause', c.hangup_cause, 'sip_code', c.sip_code,
    'route', c.route_tag,
    'from_no', v_src, 'from_kind', src_kind, 'from_name', src_name,
    'to_no', v_dst, 'to_kind', dst_kind, 'to_name', dst_name,
    'dial_no', coalesce(c.dialed_e164, v_dialled, c.destination_number),
    'final_ext', v_final_ext, 'final_name', v_final_name,
    'trunk_name', v_trunk,
    'billing_code', cj ->> 'billing_code',
    'bill_rate', ch.per_minute, 'bill_cost', ch.cost, 'bill_name', ch.rate_name, 'currency', ch.currency,
    'missed_queue_extensions', to_jsonb(coalesce(v_missed, '{}')));
END $$;
ALTER FUNCTION cdr_export_facts(cdrs) OWNER TO zen_cdr_export;
REVOKE ALL ON FUNCTION cdr_export_facts(cdrs) FROM PUBLIC;
