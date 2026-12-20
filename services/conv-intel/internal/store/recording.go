package store

import (
	"context"
	"fmt"
	"github.com/jackc/pgx/v5"
	"time"
)

// QueueRecordings reconciles recording_ready events, including events missed
// across a restart. Never reopen a completed job or replace a transcript.
func (s *Store) QueueRecordings(ctx context.Context, tid string, from time.Time) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO insight_conversations AS dst
 (tenant_id,call_id,channel,status,source,direction,started_at,ended_at,post_call_status,post_call_next_at,agent_extension,queue_id)
 SELECT r.tenant_id,r.call_id,'voice','ended','recording',r.direction,r.started_at,r.ready_at,'pending',now(),nullif(r.agent_extension,''),r.queue_id
 FROM rec_recordings r
 JOIN insight_settings s ON s.tenant_id=r.tenant_id
 LEFT JOIN insight_conversations c ON c.tenant_id=r.tenant_id AND c.call_id=r.call_id
 WHERE r.tenant_id=$1 AND r.status='ready' AND r.deleted_at IS NULL AND r.started_at >= $2 AND r.ready_at >= $2
 AND s.settings->>'mode'='post_call' AND coalesce(s.settings->>'on_prem_only','false')='false'
 AND (c.id IS NULL OR (c.channel='voice' AND c.started_at >= $2 AND c.post_call_status='none' AND c.status='ended'
 AND NOT EXISTS(SELECT FROM insight_segments g WHERE g.conversation_id=c.id)))
 ORDER BY r.ready_at LIMIT 25
 ON CONFLICT (tenant_id,call_id) DO UPDATE SET source='recording',post_call_status='pending',post_call_next_at=now(),updated_at=now()
 WHERE dst.status='ended' AND dst.post_call_status='none'`, tid, from)
		return err
	})
}

func (s *Store) VoiceJob(ctx context.Context, tid, id string) (manual, replace bool, duration int64, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT c.voice_requested_at IS NOT NULL,c.voice_replace,coalesce(r.duration_sec*1000,0)::bigint
 FROM insight_conversations c JOIN rec_recordings r USING(tenant_id,call_id)
 WHERE c.id=$1 AND r.status='ready' AND r.deleted_at IS NULL`, id).Scan(&manual, &replace, &duration)
	})
	return
}
func (s *Store) VoiceMood(ctx context.Context, tid, id string, value *float64) error {
	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET customer_sentiment=$2 WHERE id=$1`, id, value)
		return err
	})
}
func (s *Store) RecordingFile(ctx context.Context, tid, id string, from time.Time) (path string, roles []string, err error) {
	err = s.Tx(ctx, tid, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `SELECT path,channel_roles FROM rec_recordings WHERE tenant_id=$1 AND call_id=$2 AND started_at >= $3 AND ready_at >= $3 AND status='ready' AND deleted_at IS NULL`, tid, id, from).Scan(&path, &roles)
	})
	return
}

// Store the full transcript atomically. A retry can reuse it for summarization.
func (s *Store) SaveRecordingSegments(ctx context.Context, tid, id string, segs []Segment) error {

	return s.Tx(ctx, tid, func(tx pgx.Tx) error {
		var exists, replace bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT FROM insight_segments WHERE conversation_id=$1),voice_replace FROM insight_conversations WHERE id=$1 FOR UPDATE`, id).Scan(&exists, &replace); err != nil {
			return err
		}
		if len(segs) == 0 {
			if exists && replace {
				return fmt.Errorf("no new speech detected; original transcript kept")
			}
			return nil
		}
		if exists && !replace {
			return nil
		}
		if replace {
			if _, err := tx.Exec(ctx, `DELETE FROM insight_segments WHERE conversation_id=$1`, id); err != nil {
				return err
			}
		}
		lang := segs[0].Lang
		for i, g := range segs {
			if g.Lang != lang {
				lang = "mul"
			}
			if _, err := tx.Exec(ctx, `INSERT INTO insight_segments (tenant_id,conversation_id,seq,speaker,text,lang,start_ms,end_ms,confidence,voice_side) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, tid, id, i+1, g.Speaker, SafeText(g.Text), nullIf(g.Lang), g.StartMS, g.EndMS, g.Confidence, nullIf(g.VoiceSide)); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, `UPDATE insight_conversations SET language=$2,voice_replace=false,updated_at=now() WHERE id=$1`, id, nullIf(lang))
		return err
	})
}
