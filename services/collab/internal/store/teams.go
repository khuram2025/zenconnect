package store

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// Team is a named set of people with channels (migration 133).
type Team struct {
	ID          string    `json:"id"`
	Name        string    `json:"name"`
	Description *string   `json:"description"`
	Visibility  string    `json:"visibility"`
	Color       string    `json:"color"`
	CreatedBy   *string   `json:"created_by"`
	CreatedAt   time.Time `json:"created_at"`
	MemberCount int       `json:"member_count"`
	// The caller's role, or nil when they are not a member (a public team they can join).
	MyRole  *string      `json:"my_role"`
	Members []TeamMember `json:"members,omitempty"`
}

// TeamMember is a person in a team.
type TeamMember struct {
	UserID   string    `json:"user_id"`
	Role     string    `json:"role"`
	JoinedAt time.Time `json:"joined_at"`
}

const teamSelect = `
	SELECT t.id::text, t.name, t.description, t.visibility, t.color, t.created_by::text, t.created_at,
	       (SELECT count(*) FROM collab_team_members x WHERE x.team_id = t.id)::int,
	       (SELECT role FROM collab_team_members x WHERE x.team_id = t.id AND x.user_id = $1::uuid)
	FROM collab_teams t`

func scanTeam(r pgx.Row) (Team, error) {
	var t Team
	err := r.Scan(&t.ID, &t.Name, &t.Description, &t.Visibility, &t.Color, &t.CreatedBy, &t.CreatedAt, &t.MemberCount, &t.MyRole)
	return t, mapErr(err)
}

func collectTeams(rows pgx.Rows, err error) ([]Team, error) {
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Team{}
	for rows.Next() {
		t, err := scanTeam(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// Teams lists the caller's teams by name; with discover, the public teams they are not in instead.
func (t *Tx) Teams(ctx context.Context, user string, discover bool) ([]Team, error) {
	if discover {
		return collectTeams(t.tx.Query(ctx, teamSelect+`
			WHERE t.visibility = 'public' AND NOT EXISTS (SELECT 1 FROM collab_team_members x WHERE x.team_id = t.id AND x.user_id = $1::uuid)
			ORDER BY lower(t.name), t.id LIMIT 200`, user))
	}
	return collectTeams(t.tx.Query(ctx, teamSelect+`
		WHERE EXISTS (SELECT 1 FROM collab_team_members x WHERE x.team_id = t.id AND x.user_id = $1::uuid)
		ORDER BY lower(t.name), t.id`, user))
}

// Team returns a team with its members. Private teams are visible only to their members.
func (t *Tx) Team(ctx context.Context, user, id string) (Team, error) {
	tm, err := scanTeam(t.tx.QueryRow(ctx, teamSelect+` WHERE t.id = $2::uuid`, user, id))
	if err != nil {
		return tm, err
	}
	if tm.MyRole == nil && tm.Visibility != "public" {
		return tm, ErrNotFound
	}
	rows, err := t.tx.Query(ctx, `SELECT user_id::text, role, joined_at FROM collab_team_members WHERE team_id = $1
		ORDER BY role = 'owner' DESC, joined_at, user_id`, id)
	if err != nil {
		return tm, err
	}
	tm.Members, err = pgx.CollectRows(rows, pgx.RowToStructByPos[TeamMember])
	return tm, err
}

// TeamRole returns the caller's role in a team and the team's visibility (ErrNotFound when the team
// does not exist; role "" when the caller is not a member).
func (t *Tx) TeamRole(ctx context.Context, user, team string) (role, visibility string, err error) {
	var r *string
	err = t.tx.QueryRow(ctx, `SELECT t.visibility, m.role FROM collab_teams t
		LEFT JOIN collab_team_members m ON m.team_id = t.id AND m.user_id = $1::uuid WHERE t.id = $2::uuid FOR UPDATE OF t`, user, team).Scan(&visibility, &r)
	if r != nil {
		role = *r
	}
	return role, visibility, mapErr(err)
}

// TeamMemberIDs returns the user ids of a team's members.
func (t *Tx) TeamMemberIDs(ctx context.Context, team string) ([]string, error) {
	rows, err := t.tx.Query(ctx, `SELECT user_id::text FROM collab_team_members WHERE team_id = $1 ORDER BY joined_at, user_id`, team)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// NewTeam is a team to create.
type NewTeam struct {
	Name, Visibility, Color string
	Description             *string
	CreatedBy               string
	Members                 []string // besides the creator, who is the owner
}

// CreateTeam inserts a team, its members and its General channel. Returns the team and channel ids.
func (t *Tx) CreateTeam(ctx context.Context, n NewTeam) (string, string, error) {
	var id string
	err := t.tx.QueryRow(ctx, `INSERT INTO collab_teams (tenant_id, name, description, visibility, color, created_by)
		VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`, t.TenantID, n.Name, n.Description, n.Visibility, n.Color, n.CreatedBy).Scan(&id)
	if err != nil {
		return "", "", mapErr(err)
	}
	if _, err := t.tx.Exec(ctx, `INSERT INTO collab_team_members (tenant_id, team_id, user_id, role) VALUES ($1, $2, $3, 'owner')`,
		t.TenantID, id, n.CreatedBy); err != nil {
		return "", "", mapErr(err)
	}
	if _, err := t.addTeamMembers(ctx, id, n.Members); err != nil {
		return "", "", err
	}
	general := "General"
	ch, err := t.CreateChannel(ctx, id, general, nil, n.CreatedBy, true)
	return id, ch, err
}

// CreateChannel adds a channel to a team; every team member joins it (owners as owners).
func (t *Tx) CreateChannel(ctx context.Context, team, title string, topic *string, createdBy string, general bool) (string, error) {
	var id string
	err := t.tx.QueryRow(ctx, `INSERT INTO collab_conversations (tenant_id, kind, title, topic, created_by, team_id, is_general)
		VALUES ($1, 'channel', $2, $3, $4, $5, $6) RETURNING id::text`, t.TenantID, title, topic, createdBy, team, general).Scan(&id)
	if err != nil {
		return "", mapErr(err)
	}
	_, err = t.tx.Exec(ctx, `INSERT INTO collab_members (tenant_id, conversation_id, user_id, role)
		SELECT $1, $2, user_id, role FROM collab_team_members WHERE team_id = $3`, t.TenantID, id, team)
	return id, mapErr(err)
}

// TeamChannels returns the ids of a team's channels.
func (t *Tx) TeamChannels(ctx context.Context, team string) ([]string, error) {
	rows, err := t.tx.Query(ctx, `SELECT id::text FROM collab_conversations WHERE team_id = $1 ORDER BY is_general DESC, lower(title)`, team)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// UpdateTeam changes a team's name, description, visibility or colour (nil = unchanged).
func (t *Tx) UpdateTeam(ctx context.Context, id string, name, description, visibility, color *string, setDescription bool) error {
	tag, err := t.tx.Exec(ctx, `UPDATE collab_teams SET name = coalesce($2, name), visibility = coalesce($4, visibility),
		color = coalesce($5, color), description = CASE WHEN $6 THEN $3 ELSE description END, updated_at = now() WHERE id = $1`,
		id, name, description, visibility, color, setDescription)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return mapErr(err)
}

// AddTeamMembers adds people (already checked to be enabled users) to a team and all its channels.
func (t *Tx) AddTeamMembers(ctx context.Context, team string, users []string) ([]string, error) {
	return t.addTeamMembers(ctx, team, users)
}

func (t *Tx) addTeamMembers(ctx context.Context, team string, users []string) ([]string, error) {
	added := []string{}
	for _, u := range users {
		tag, err := t.tx.Exec(ctx, `INSERT INTO collab_team_members (tenant_id, team_id, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
			t.TenantID, team, u)
		if err != nil {
			return nil, mapErr(err)
		}
		if tag.RowsAffected() == 1 {
			added = append(added, u)
		}
	}
	if len(added) > 0 {
		// New members start with every existing message read, as when someone is added to a group.
		if _, err := t.tx.Exec(ctx, `INSERT INTO collab_members (tenant_id, conversation_id, user_id, last_read_seq)
			SELECT $1, c.id, u, c.last_seq FROM collab_conversations c, unnest($3::uuid[]) u
			WHERE c.team_id = $2 ON CONFLICT DO NOTHING`, t.TenantID, team, added); err != nil {
			return nil, mapErr(err)
		}
	}
	return added, nil
}

// RemoveTeamMember removes a person from a team and its channels. The last owner can't leave while
// others remain (ErrLastOwner); when the last person leaves, the team is deleted.
func (t *Tx) RemoveTeamMember(ctx context.Context, team, user string) (deleted bool, err error) {
	var rp *string
	var owners, total int
	err = t.tx.QueryRow(ctx, `SELECT (SELECT role FROM collab_team_members WHERE team_id = $1 AND user_id = $2),
		count(*) FILTER (WHERE role = 'owner'), count(*) FROM collab_team_members WHERE team_id = $1`, team, user).Scan(&rp, &owners, &total)
	if err != nil {
		return false, mapErr(err)
	}
	if rp == nil {
		return false, ErrNotFound
	}
	role := *rp
	if total == 1 {
		_, err = t.tx.Exec(ctx, `DELETE FROM collab_teams WHERE id = $1`, team)
		return true, mapErr(err)
	}
	if role == "owner" && owners == 1 {
		return false, ErrLastOwner
	}
	if _, err := t.tx.Exec(ctx, `DELETE FROM collab_members m USING collab_conversations c
		WHERE c.id = m.conversation_id AND c.team_id = $1 AND m.user_id = $2`, team, user); err != nil {
		return false, mapErr(err)
	}
	_, err = t.tx.Exec(ctx, `DELETE FROM collab_team_members WHERE team_id = $1 AND user_id = $2`, team, user)
	return false, mapErr(err)
}

// ErrLastOwner means the team's only owner tried to leave or step down while others remain.
var ErrLastOwner = errors.New("last owner")

// SetTeamRole makes a team member an owner or a member, in the team and its channels.
func (t *Tx) SetTeamRole(ctx context.Context, team, user, role string) error {
	if role == "member" {
		var owners int
		var cur *string
		if err := t.tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE role = 'owner'),
			(SELECT role FROM collab_team_members WHERE team_id = $1 AND user_id = $2) FROM collab_team_members WHERE team_id = $1`, team, user).Scan(&owners, &cur); err != nil {
			return mapErr(err)
		}
		if cur != nil && *cur == "owner" && owners == 1 {
			return ErrLastOwner
		}
	}
	tag, err := t.tx.Exec(ctx, `UPDATE collab_team_members SET role = $3 WHERE team_id = $1 AND user_id = $2`, team, user, role)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	_, err = t.tx.Exec(ctx, `UPDATE collab_members m SET role = $3 FROM collab_conversations c
		WHERE c.id = m.conversation_id AND c.team_id = $1 AND m.user_id = $2`, team, user, role)
	return mapErr(err)
}

// DeleteTeam removes a team with its channels and their messages.
func (t *Tx) DeleteTeam(ctx context.Context, team string) error {
	tag, err := t.tx.Exec(ctx, `DELETE FROM collab_teams WHERE id = $1`, team)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return mapErr(err)
}

// ChannelInfo returns a channel's team and whether it is the General channel.
func (t *Tx) ChannelInfo(ctx context.Context, conv string) (team string, general bool, err error) {
	var tp *string
	err = t.tx.QueryRow(ctx, `SELECT team_id::text, is_general FROM collab_conversations WHERE id = $1`, conv).Scan(&tp, &general)
	if tp != nil {
		team = *tp
	}
	return team, general, mapErr(err)
}

// DeleteConversation removes a conversation with its messages (used for channels).
func (t *Tx) DeleteConversation(ctx context.Context, conv string) error {
	tag, err := t.tx.Exec(ctx, `DELETE FROM collab_conversations WHERE id = $1`, conv)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return mapErr(err)
}

// ---- files of a conversation --------------------------------------------------

// SharedFile is a file sent in a conversation, for its Files tab.
type SharedFile struct {
	FileRef
	MessageID string    `json:"message_id"`
	SenderID  *string   `json:"sender_id"`
	SentAt    time.Time `json:"sent_at"`
}

// Files lists the files sent in a conversation, newest first.
func (t *Tx) Files(ctx context.Context, conv string, limit int) ([]SharedFile, error) {
	rows, err := t.tx.Query(ctx, `SELECT f.id::text, f.filename, f.content_type, f.size, f.width, f.height, m.id::text, m.sender_id::text, m.created_at
		FROM collab_files f JOIN collab_messages m ON m.id = f.message_id
		WHERE f.conversation_id = $1 AND m.deleted_at IS NULL ORDER BY m.created_at DESC, f.id LIMIT $2`, conv, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SharedFile{}
	for rows.Next() {
		var f SharedFile
		if err := rows.Scan(&f.ID, &f.Filename, &f.ContentType, &f.Size, &f.Width, &f.Height, &f.MessageID, &f.SenderID, &f.SentAt); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

// ---- activity and saved messages (migration 134) -----------------------------------

// ActivityItem is one entry of a person's Activity feed.
type ActivityItem struct {
	// Type is mention, reply or reaction.
	Type           string    `json:"type"`
	At             time.Time `json:"at"`
	ActorID        *string   `json:"actor_id"`
	ConversationID string    `json:"conversation_id"`
	Emoji          *string   `json:"emoji,omitempty"`
	Message        Message   `json:"message"`
	Unread         bool      `json:"unread"`
}

// Activity lists mentions of the user, replies in threads they posted or replied in, and reactions to
// their messages, from the last 30 days, newest first. Items newer than seen are unread.
func (t *Tx) Activity(ctx context.Context, user string, limit int) ([]ActivityItem, *time.Time, error) {
	var seen *time.Time
	if err := t.tx.QueryRow(ctx, `SELECT activity_seen_at FROM collab_profiles WHERE user_id = $1`, user).Scan(&seen); err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, err
	}
	rows, err := t.tx.Query(ctx, `
		WITH mine AS (SELECT conversation_id FROM collab_members WHERE user_id = $1::uuid),
		ev AS (
		  (SELECT 'mention' AS type, m.created_at AS at, m.sender_id AS actor, m.id AS mid, NULL::text AS emoji
		     FROM collab_messages m
		    WHERE m.mentions @> ARRAY[$1::uuid] AND m.deleted_at IS NULL AND m.sender_id IS DISTINCT FROM $1::uuid
		      AND m.created_at > now() - interval '30 days' AND m.conversation_id IN (SELECT conversation_id FROM mine)
		    ORDER BY m.created_at DESC LIMIT $2)
		  UNION ALL
		  (SELECT 'reply', r.created_at, r.sender_id, r.id, NULL
		     FROM collab_messages r
		    WHERE r.thread_root IN (
		            SELECT coalesce(x.thread_root, x.id) FROM collab_messages x
		             WHERE x.sender_id = $1::uuid AND x.created_at > now() - interval '60 days'
		               AND (x.thread_root IS NOT NULL OR x.bumped_seq IS NOT NULL))
		      AND r.sender_id IS DISTINCT FROM $1::uuid AND r.deleted_at IS NULL AND NOT (r.mentions @> ARRAY[$1::uuid])
		      AND r.created_at > now() - interval '30 days' AND r.conversation_id IN (SELECT conversation_id FROM mine)
		    ORDER BY r.created_at DESC LIMIT $2)
		  UNION ALL
		  (SELECT 'reaction', x.created_at, x.user_id, x.message_id, x.emoji
		     FROM collab_reactions x JOIN collab_messages m ON m.id = x.message_id
		    WHERE m.sender_id = $1::uuid AND x.user_id <> $1::uuid AND x.created_at > now() - interval '30 days'
		      AND m.conversation_id IN (SELECT conversation_id FROM mine)
		    ORDER BY x.created_at DESC LIMIT $2))
		SELECT type, at, actor::text, mid::text, emoji FROM ev ORDER BY at DESC LIMIT $2`, user, limit)
	if err != nil {
		return nil, nil, err
	}
	type ev struct {
		typ   string
		at    time.Time
		actor *string
		mid   string
		emoji *string
	}
	var evs []ev
	for rows.Next() {
		var e ev
		if err := rows.Scan(&e.typ, &e.at, &e.actor, &e.mid, &e.emoji); err != nil {
			rows.Close()
			return nil, nil, err
		}
		evs = append(evs, e)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	out := []ActivityItem{}
	for _, e := range evs {
		m, err := t.MessageByID(ctx, e.mid)
		if err != nil {
			continue
		}
		out = append(out, ActivityItem{Type: e.typ, At: e.at, ActorID: e.actor, ConversationID: m.ConversationID, Emoji: e.emoji,
			Message: m, Unread: seen == nil || e.at.After(*seen)})
	}
	return out, seen, nil
}

// SeeActivity marks the feed as seen up to now.
func (t *Tx) SeeActivity(ctx context.Context, user string) error {
	_, err := t.tx.Exec(ctx, `INSERT INTO collab_profiles (tenant_id, user_id, activity_seen_at) VALUES ($1, $2, now())
		ON CONFLICT (tenant_id, user_id) DO UPDATE SET activity_seen_at = now()`, t.TenantID, user)
	return mapErr(err)
}

// SetSaved saves or unsaves a message the user can see.
func (t *Tx) SetSaved(ctx context.Context, user, conv, mid string, on bool) error {
	if !on {
		_, err := t.tx.Exec(ctx, `DELETE FROM collab_saved WHERE user_id = $1 AND message_id = $2`, user, mid)
		return mapErr(err)
	}
	tag, err := t.tx.Exec(ctx, `INSERT INTO collab_saved (tenant_id, user_id, message_id)
		SELECT $1, $2, id FROM collab_messages WHERE id = $3 AND conversation_id = $4 AND deleted_at IS NULL AND kind <> 'system'
		ON CONFLICT DO NOTHING`, t.TenantID, user, mid, conv)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		var ok bool
		if err := t.tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM collab_saved WHERE user_id = $1 AND message_id = $2)`, user, mid).Scan(&ok); err != nil {
			return err
		}
		if !ok {
			return ErrNotFound
		}
	}
	return nil
}

// Saved lists the user's saved messages from conversations they are still in, newest saved first.
func (t *Tx) Saved(ctx context.Context, user string, limit int) ([]Message, error) {
	rows, err := t.tx.Query(ctx, `SELECT x.* FROM collab_saved s
		JOIN collab_members me ON me.user_id = s.user_id
		CROSS JOIN LATERAL (`+msgSelect+` WHERE m.id = s.message_id AND m.conversation_id = me.conversation_id AND m.deleted_at IS NULL) x
		WHERE s.user_id = $1 ORDER BY s.created_at DESC LIMIT $2`, user, limit)
	if err != nil {
		return nil, err
	}
	return collectMsgs(rows)
}
