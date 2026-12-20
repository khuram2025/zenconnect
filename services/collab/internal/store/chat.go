package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

// Member is a person in a conversation.
type Member struct {
	UserID      string     `json:"user_id"`
	Role        string     `json:"role"`
	LastReadSeq int64      `json:"last_read_seq"`
	LastReadAt  *time.Time `json:"last_read_at"`
}

// MyState is the caller's own settings and counters in a conversation.
type MyState struct {
	Role          string `json:"role"`
	LastReadSeq   int64  `json:"last_read_seq"`
	Muted         bool   `json:"muted"`
	Pinned        bool   `json:"pinned"`
	Hidden        bool   `json:"hidden"`
	Unread        int    `json:"unread"`
	MentionUnread int    `json:"mention_unread"`
}

// LastMessage is the newest message of a conversation, shortened for lists.
type LastMessage struct {
	ID        string    `json:"id"`
	Seq       int64     `json:"seq"`
	SenderID  *string   `json:"sender_id"`
	Kind      string    `json:"kind"`
	Preview   string    `json:"preview"`
	HasFiles  bool      `json:"has_files"`
	Deleted   bool      `json:"deleted"`
	CreatedAt time.Time `json:"created_at"`
}

// Conversation is a conversation as one member sees it.
type Conversation struct {
	ID            string       `json:"id"`
	Kind          string       `json:"kind"`
	Title         *string      `json:"title"`
	Topic         *string      `json:"topic"`
	CreatedBy     *string      `json:"created_by"`
	CreatedAt     time.Time    `json:"created_at"`
	UpdatedAt     time.Time    `json:"updated_at"`
	LastSeq       int64        `json:"last_seq"`
	LastMessageAt *time.Time   `json:"last_message_at"`
	LastMessage   *LastMessage `json:"last_message"`
	Members       []Member     `json:"members"`
	Me            MyState      `json:"me"`
	// Channels only: the team and whether this is the team's General channel.
	TeamID    *string `json:"team_id"`
	IsGeneral bool    `json:"is_general"`
}

// MemberIDs returns the member user ids.
func (c Conversation) MemberIDs() []string {
	out := make([]string, len(c.Members))
	for i, m := range c.Members {
		out[i] = m.UserID
	}
	return out
}

// DirectKey is the key of a direct conversation between two people.
func DirectKey(a, b string) string {
	if b < a {
		a, b = b, a
	}
	return a + ":" + b
}

const convSelect = `
	SELECT c.id::text, c.kind, c.title, c.topic, c.created_by::text, c.created_at, c.updated_at, c.last_seq, c.last_message_at,
	       me.role, me.last_read_seq, me.muted, me.pinned, me.hidden,
	       (SELECT count(*) FROM collab_messages m WHERE m.conversation_id = c.id AND m.seq > me.last_read_seq
	          AND m.deleted_at IS NULL AND m.kind <> 'system' AND m.sender_id IS DISTINCT FROM me.user_id)::int,
	       (SELECT count(*) FROM collab_messages m WHERE m.conversation_id = c.id AND m.seq > me.last_read_seq
	          AND m.deleted_at IS NULL AND me.user_id = ANY (m.mentions))::int,
	       lm.id::text, lm.seq, lm.sender_id::text, lm.kind, left(lm.body, 160), lm.deleted_at IS NOT NULL, lm.created_at,
	       EXISTS (SELECT 1 FROM collab_files f WHERE f.message_id = lm.id),
	       (SELECT coalesce(json_agg(json_build_object('user_id', mm.user_id, 'role', mm.role, 'last_read_seq', mm.last_read_seq,
	                'last_read_at', mm.last_read_at) ORDER BY mm.joined_at, mm.user_id), '[]')
	          FROM collab_members mm WHERE mm.conversation_id = c.id),
	       c.team_id::text, c.is_general
	FROM collab_conversations c
	JOIN collab_members me ON me.conversation_id = c.id AND me.user_id = $1::uuid
	LEFT JOIN LATERAL (SELECT * FROM collab_messages m WHERE m.conversation_id = c.id ORDER BY m.seq DESC LIMIT 1) lm ON true`

func scanConv(r pgx.Row) (Conversation, error) {
	var c Conversation
	var lmID, lmKind, lmPrev *string
	var lmSender *string
	var lmSeq *int64
	var lmDel *bool
	var lmAt *time.Time
	var hasFiles bool
	var members []byte
	err := r.Scan(&c.ID, &c.Kind, &c.Title, &c.Topic, &c.CreatedBy, &c.CreatedAt, &c.UpdatedAt, &c.LastSeq, &c.LastMessageAt,
		&c.Me.Role, &c.Me.LastReadSeq, &c.Me.Muted, &c.Me.Pinned, &c.Me.Hidden, &c.Me.Unread, &c.Me.MentionUnread,
		&lmID, &lmSeq, &lmSender, &lmKind, &lmPrev, &lmDel, &lmAt, &hasFiles, &members, &c.TeamID, &c.IsGeneral)
	if err != nil {
		return c, mapErr(err)
	}
	if lmID != nil {
		c.LastMessage = &LastMessage{ID: *lmID, Seq: *lmSeq, SenderID: lmSender, Kind: *lmKind, HasFiles: hasFiles, Deleted: *lmDel, CreatedAt: *lmAt}
		if !*lmDel {
			c.LastMessage.Preview = strings.Join(strings.Fields(*lmPrev), " ")
		} else {
			c.LastMessage.HasFiles = false
		}
	}
	if err := json.Unmarshal(members, &c.Members); err != nil {
		return c, err
	}
	return c, nil
}

// Conversations lists the caller's conversations, pinned first, newest activity first. Channels are
// listed only when includeChannels is set (apps that predate teams show chats only).
func (t *Tx) Conversations(ctx context.Context, user string, includeHidden, includeChannels bool, limit int) ([]Conversation, error) {
	rows, err := t.tx.Query(ctx, convSelect+`
		WHERE ($2 OR NOT me.hidden) AND ($4 OR c.kind <> 'channel')
		ORDER BY me.pinned DESC, coalesce(c.last_message_at, c.created_at) DESC, c.id
		LIMIT $3`, user, includeHidden, limit, includeChannels)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Conversation
	for rows.Next() {
		c, err := scanConv(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// Conversation returns one conversation the caller is a member of.
func (t *Tx) Conversation(ctx context.Context, user, id string) (Conversation, error) {
	return scanConv(t.tx.QueryRow(ctx, convSelect+` WHERE c.id = $2::uuid`, user, id))
}

// MemberRole returns the caller's role in a conversation and locks the conversation row
// when lock is set (message sequence numbers are taken under this lock).
func (t *Tx) MemberRole(ctx context.Context, user, conv string) (kind, role string, err error) {
	err = t.tx.QueryRow(ctx, `SELECT c.kind, m.role FROM collab_conversations c
		JOIN collab_members m ON m.conversation_id = c.id AND m.user_id = $1::uuid WHERE c.id = $2::uuid`, user, conv).Scan(&kind, &role)
	return kind, role, mapErr(err)
}

// Members returns the member user ids of a conversation.
func (t *Tx) Members(ctx context.Context, conv string) ([]string, error) {
	rows, err := t.tx.Query(ctx, `SELECT user_id::text FROM collab_members WHERE conversation_id = $1 ORDER BY joined_at, user_id`, conv)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// FindDirect returns the direct conversation id for a pair, or ErrNotFound.
func (t *Tx) FindDirect(ctx context.Context, a, b string) (string, error) {
	var id string
	err := t.tx.QueryRow(ctx, `SELECT id::text FROM collab_conversations WHERE direct_key = $1`, DirectKey(a, b)).Scan(&id)
	return id, mapErr(err)
}

// CreateConversation inserts a conversation and its members; owners get role owner.
func (t *Tx) CreateConversation(ctx context.Context, kind string, title, topic *string, createdBy string, owners, members []string) (string, error) {
	var key *string
	if kind == "direct" {
		k := DirectKey(members[0], members[1])
		key = &k
	}
	var id string
	err := t.tx.QueryRow(ctx, `INSERT INTO collab_conversations (tenant_id, kind, title, topic, direct_key, created_by)
		VALUES ($1, $2, $3, $4, $5, $6) RETURNING id::text`, t.TenantID, kind, title, topic, key, createdBy).Scan(&id)
	if err != nil {
		return "", mapErr(err)
	}
	isOwner := map[string]bool{}
	for _, o := range owners {
		isOwner[o] = true
	}
	all := append(append([]string{}, owners...), members...)
	sort.Strings(all)
	seen := map[string]bool{}
	for _, u := range all {
		if seen[u] {
			continue
		}
		seen[u] = true
		role := "member"
		if isOwner[u] {
			role = "owner"
		}
		if _, err := t.tx.Exec(ctx, `INSERT INTO collab_members (tenant_id, conversation_id, user_id, role) VALUES ($1, $2, $3, $4)`,
			t.TenantID, id, u, role); err != nil {
			return "", mapErr(err)
		}
	}
	return id, nil
}

// UpdateConversation changes the title or topic.
func (t *Tx) UpdateConversation(ctx context.Context, id string, title, topic *string, setTopic bool) error {
	_, err := t.tx.Exec(ctx, `UPDATE collab_conversations SET title = coalesce($2, title),
		topic = CASE WHEN $4 THEN $3 ELSE topic END, updated_at = now() WHERE id = $1`, id, title, topic, setTopic)
	return mapErr(err)
}

// AddMembers adds people (already checked to be enabled users); returns the ones newly added.
func (t *Tx) AddMembers(ctx context.Context, conv string, users []string) ([]string, error) {
	var added []string
	for _, u := range users {
		tag, err := t.tx.Exec(ctx, `INSERT INTO collab_members (tenant_id, conversation_id, user_id, last_read_seq)
			SELECT $1, $2, $3, last_seq FROM collab_conversations WHERE id = $2 ON CONFLICT DO NOTHING`, t.TenantID, conv, u)
		if err != nil {
			return nil, mapErr(err)
		}
		if tag.RowsAffected() == 1 {
			added = append(added, u)
		}
	}
	return added, nil
}

// RemoveMember removes a person; when the last owner leaves, the longest-standing member becomes owner.
func (t *Tx) RemoveMember(ctx context.Context, conv, user string) error {
	tag, err := t.tx.Exec(ctx, `DELETE FROM collab_members WHERE conversation_id = $1 AND user_id = $2`, conv, user)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	_, err = t.tx.Exec(ctx, `UPDATE collab_members SET role = 'owner'
		WHERE conversation_id = $1 AND NOT EXISTS (SELECT 1 FROM collab_members WHERE conversation_id = $1 AND role = 'owner')
		  AND user_id = (SELECT user_id FROM collab_members WHERE conversation_id = $1 ORDER BY joined_at, user_id LIMIT 1)`, conv)
	return mapErr(err)
}

// SetMemberRole makes a member an owner or a plain member.
func (t *Tx) SetMemberRole(ctx context.Context, conv, user, role string) error {
	tag, err := t.tx.Exec(ctx, `UPDATE collab_members SET role = $3 WHERE conversation_id = $1 AND user_id = $2`, conv, user, role)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return mapErr(err)
}

// MemberPrefs changes the caller's mute, pin and hide flags (nil = unchanged).
func (t *Tx) MemberPrefs(ctx context.Context, conv, user string, muted, pinned, hidden *bool) error {
	tag, err := t.tx.Exec(ctx, `UPDATE collab_members SET muted = coalesce($3, muted), pinned = coalesce($4, pinned),
		hidden = coalesce($5, hidden) WHERE conversation_id = $1 AND user_id = $2`, conv, user, muted, pinned, hidden)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return mapErr(err)
}

// MarkRead moves the caller's read marker forward (never back). Returns the new marker and whether it moved.
func (t *Tx) MarkRead(ctx context.Context, conv, user string, seq int64) (int64, bool, error) {
	var got int64
	err := t.tx.QueryRow(ctx, `UPDATE collab_members m SET last_read_seq = least($3, c.last_seq), last_read_at = now()
		FROM collab_conversations c
		WHERE c.id = m.conversation_id AND m.conversation_id = $1 AND m.user_id = $2 AND least($3, c.last_seq) > m.last_read_seq
		RETURNING m.last_read_seq`, conv, user, seq).Scan(&got)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	return got, err == nil, mapErr(err)
}

// ---- messages -----------------------------------------------------------------

// FileRef describes an attached file.
type FileRef struct {
	ID          string `json:"id"`
	Filename    string `json:"filename"`
	ContentType string `json:"content_type"`
	Size        int    `json:"size"`
	Width       *int   `json:"width"`
	Height      *int   `json:"height"`
}

// Reaction is one emoji on a message and who added it.
type Reaction struct {
	Emoji   string   `json:"emoji"`
	UserIDs []string `json:"user_ids"`
}

// ReplyRef is the message a reply quotes.
type ReplyRef struct {
	ID       string  `json:"id"`
	SenderID *string `json:"sender_id"`
	Preview  string  `json:"preview"`
	Deleted  bool    `json:"deleted"`
}

// Message is a chat message.
type Message struct {
	ID             string         `json:"id"`
	ConversationID string         `json:"conversation_id"`
	Seq            int64          `json:"seq"`
	SenderID       *string        `json:"sender_id"`
	Kind           string         `json:"kind"`
	Body           string         `json:"body"`
	ReplyTo        *ReplyRef      `json:"reply_to"`
	Mentions       []string       `json:"mentions"`
	Meta           map[string]any `json:"meta"`
	ClientID       *string        `json:"client_id"`
	Files          []FileRef      `json:"files"`
	Reactions      []Reaction     `json:"reactions"`
	CreatedAt      time.Time      `json:"created_at"`
	EditedAt       *time.Time     `json:"edited_at"`
	DeletedAt      *time.Time     `json:"deleted_at"`
	// Channel threads: a reply names its post; a post carries its thread summary.
	ThreadRoot *string `json:"thread_root"`
	Subject    *string `json:"subject"`
	Priority   string  `json:"priority"`
	// ActivitySeq orders channel posts: the post's seq, or its newest reply's.
	ActivitySeq int64          `json:"activity_seq"`
	Thread      *ThreadSummary `json:"thread,omitempty"`
}

// ThreadSummary describes the replies to a channel post.
type ThreadSummary struct {
	Count   int        `json:"count"`
	LastAt  *time.Time `json:"last_at"`
	UserIDs []string   `json:"user_ids"`
	// Latest holds the newest replies (up to two), oldest first, when the page asks for them.
	Latest []Message `json:"latest"`
}

const msgSelect = `
	SELECT m.id::text, m.conversation_id::text, m.seq, m.sender_id::text, m.kind, m.body, m.mentions::text[], m.meta, m.client_id,
	       m.created_at, m.edited_at, m.deleted_at,
	       r.id::text, r.sender_id::text, left(r.body, 160), r.deleted_at IS NOT NULL,
	       (SELECT coalesce(json_agg(json_build_object('id', f.id, 'filename', f.filename, 'content_type', f.content_type,
	                'size', f.size, 'width', f.width, 'height', f.height) ORDER BY f.created_at, f.id), '[]')
	          FROM collab_files f WHERE f.message_id = m.id),
	       (SELECT coalesce(json_agg(json_build_object('emoji', x.emoji, 'user_ids', x.users) ORDER BY x.first), '[]')
	          FROM (SELECT emoji, array_agg(user_id ORDER BY created_at) AS users, min(created_at) AS first
	                FROM collab_reactions WHERE message_id = m.id GROUP BY emoji) x),
	       m.thread_root::text, m.subject, m.priority, coalesce(m.bumped_seq, m.seq),
	       CASE WHEN m.thread_root IS NULL AND m.bumped_seq IS NOT NULL THEN
	         (SELECT json_build_object('count', count(*), 'last_at', max(t.created_at),
	                 'user_ids', (SELECT coalesce(json_agg(u.sender_id ORDER BY u.at DESC), '[]') FROM
	                   (SELECT sender_id, max(created_at) AS at FROM collab_messages
	                     WHERE thread_root = m.id AND deleted_at IS NULL AND sender_id IS NOT NULL
	                     GROUP BY sender_id ORDER BY at DESC LIMIT 5) u))
	            FROM collab_messages t WHERE t.thread_root = m.id AND t.deleted_at IS NULL) END
	FROM collab_messages m
	LEFT JOIN collab_messages r ON r.id = m.reply_to`

func scanMsg(r pgx.Row) (Message, error) {
	var m Message
	var rID, rSender, rPrev *string
	var rDel *bool
	var files, reactions, thread []byte
	err := r.Scan(&m.ID, &m.ConversationID, &m.Seq, &m.SenderID, &m.Kind, &m.Body, &m.Mentions, &m.Meta, &m.ClientID,
		&m.CreatedAt, &m.EditedAt, &m.DeletedAt, &rID, &rSender, &rPrev, &rDel, &files, &reactions,
		&m.ThreadRoot, &m.Subject, &m.Priority, &m.ActivitySeq, &thread)
	if err != nil {
		return m, mapErr(err)
	}
	if thread != nil {
		m.Thread = &ThreadSummary{}
		if err := json.Unmarshal(thread, m.Thread); err != nil {
			return m, err
		}
		if m.Thread.UserIDs == nil {
			m.Thread.UserIDs = []string{}
		}
		m.Thread.Latest = []Message{}
	}
	if rID != nil {
		m.ReplyTo = &ReplyRef{ID: *rID, SenderID: rSender, Deleted: *rDel}
		if !*rDel {
			m.ReplyTo.Preview = strings.Join(strings.Fields(*rPrev), " ")
		}
	}
	if err := json.Unmarshal(files, &m.Files); err != nil {
		return m, err
	}
	if err := json.Unmarshal(reactions, &m.Reactions); err != nil {
		return m, err
	}
	if m.DeletedAt != nil {
		m.Body, m.Files, m.Mentions, m.Meta, m.Subject = "", []FileRef{}, []string{}, map[string]any{}, nil
	}
	if m.Mentions == nil {
		m.Mentions = []string{}
	}
	return m, nil
}

// Page selects which messages of a conversation to read.
type Page struct {
	Before, After int64 // older than / newer than this seq (posts mode: this activity seq)
	Limit         int
	// Posts lists only channel posts (no thread replies), ordered by their newest activity, each with its
	// thread summary and newest replies.
	Posts bool
	// Thread lists the replies to this post, oldest first.
	Thread string
}

// Messages pages through a conversation, oldest first: before (older than seq) or after (newer than seq).
func (t *Tx) Messages(ctx context.Context, conv string, p Page) ([]Message, error) {
	var rows pgx.Rows
	var err error
	where, order, col := ``, `m.seq`, `3`
	args := []any{conv}
	switch {
	case p.Thread != "":
		args = append(args, p.Thread)
		where = ` AND m.thread_root = $2::uuid`
	case p.Posts:
		where, order, col = ` AND m.thread_root IS NULL`, `coalesce(m.bumped_seq, m.seq)`, `22`
	}
	n := len(args)
	if p.After > 0 {
		args = append(args, p.After, p.Limit)
		rows, err = t.tx.Query(ctx, msgSelect+fmt.Sprintf(` WHERE m.conversation_id = $1%s AND %s > $%d ORDER BY %s LIMIT $%d`,
			where, order, n+1, order, n+2), args...)
	} else {
		before := p.Before
		if before <= 0 {
			before = 1 << 62
		}
		args = append(args, before, p.Limit)
		rows, err = t.tx.Query(ctx, `SELECT * FROM (`+msgSelect+fmt.Sprintf(` WHERE m.conversation_id = $1%s AND %s < $%d ORDER BY %s DESC LIMIT $%d) x ORDER BY %s`,
			where, order, n+1, order, n+2, col), args...)
	}
	if err != nil {
		return nil, err
	}
	out, err := collectMsgs(rows)
	if err != nil || !p.Posts {
		return out, err
	}
	return out, t.attachLatest(ctx, out)
}

func collectMsgs(rows pgx.Rows) ([]Message, error) {
	defer rows.Close()
	out := []Message{}
	for rows.Next() {
		m, err := scanMsg(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// attachLatest adds the newest two replies to every post that has replies.
func (t *Tx) attachLatest(ctx context.Context, posts []Message) error {
	var ids []string
	at := map[string]int{}
	for i, m := range posts {
		if m.Thread != nil && m.Thread.Count > 0 {
			ids = append(ids, m.ID)
			at[m.ID] = i
		}
	}
	if len(ids) == 0 {
		return nil
	}
	rows, err := t.tx.Query(ctx, `SELECT x.* FROM unnest($1::uuid[]) roots(id) CROSS JOIN LATERAL (`+msgSelect+`
		WHERE m.thread_root = roots.id ORDER BY m.seq DESC LIMIT 2) x ORDER BY x.seq`, ids)
	if err != nil {
		return err
	}
	replies, err := collectMsgs(rows)
	if err != nil {
		return err
	}
	for _, r := range replies {
		if i, ok := at[*r.ThreadRoot]; ok {
			posts[i].Thread.Latest = append(posts[i].Thread.Latest, r)
		}
	}
	return nil
}

// Post returns a channel post with its thread summary and newest replies.
func (t *Tx) Post(ctx context.Context, conv, id string) (Message, error) {
	m, err := t.Message(ctx, conv, id)
	if err != nil {
		return m, err
	}
	list := []Message{m}
	if err := t.attachLatest(ctx, list); err != nil {
		return m, err
	}
	return list[0], nil
}

// Message returns one message of a conversation.
func (t *Tx) Message(ctx context.Context, conv, id string) (Message, error) {
	return scanMsg(t.tx.QueryRow(ctx, msgSelect+` WHERE m.conversation_id = $1 AND m.id = $2::uuid`, conv, id))
}

// MessageByID returns a message and is used when only the message id is known.
func (t *Tx) MessageByID(ctx context.Context, id string) (Message, error) {
	return scanMsg(t.tx.QueryRow(ctx, msgSelect+` WHERE m.id = $1::uuid`, id))
}

// MessageByClientID finds a retried send.
func (t *Tx) MessageByClientID(ctx context.Context, conv, sender, clientID string) (Message, error) {
	return scanMsg(t.tx.QueryRow(ctx, msgSelect+` WHERE m.conversation_id = $1 AND m.sender_id = $2::uuid AND m.client_id = $3`, conv, sender, clientID))
}

// NewMessage is a message to insert.
type NewMessage struct {
	Conversation string
	Sender       *string
	Kind         string
	Body         string
	ReplyTo      *string
	Mentions     []string
	Meta         map[string]any
	ClientID     *string
	FileIDs      []string
	ThreadRoot   *string
	Subject      *string
	Priority     string
}

// InsertMessage takes the next sequence number, inserts the message, attaches files and
// un-hides the conversation for everyone. Files must be unsent uploads of this conversation.
func (t *Tx) InsertMessage(ctx context.Context, n NewMessage) (string, error) {
	var seq int64
	if err := t.tx.QueryRow(ctx, `UPDATE collab_conversations SET last_seq = last_seq + 1, last_message_at = now(), updated_at = now()
		WHERE id = $1 RETURNING last_seq`, n.Conversation).Scan(&seq); err != nil {
		return "", mapErr(err)
	}
	if n.ThreadRoot != nil {
		// A reply goes to a post of the same channel that is not itself a reply, and moves the post down.
		tag, err := t.tx.Exec(ctx, `UPDATE collab_messages p SET bumped_seq = $3 FROM collab_conversations c
			WHERE p.id = $1::uuid AND p.conversation_id = $2 AND p.thread_root IS NULL AND p.kind <> 'system'
			  AND p.deleted_at IS NULL AND c.id = p.conversation_id AND c.kind = 'channel'`, *n.ThreadRoot, n.Conversation, seq)
		if err != nil {
			return "", mapErr(err)
		}
		if tag.RowsAffected() != 1 {
			return "", ErrBadThread
		}
	}
	if n.Priority == "" {
		n.Priority = "normal"
	}
	if n.ReplyTo != nil {
		var ok bool
		if err := t.tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM collab_messages WHERE id = $1::uuid AND conversation_id = $2)`,
			*n.ReplyTo, n.Conversation).Scan(&ok); err != nil {
			return "", err
		}
		if !ok {
			return "", ErrBadReply
		}
	}
	if n.Meta == nil {
		n.Meta = map[string]any{}
	}
	if n.Mentions == nil {
		n.Mentions = []string{}
	}
	var id string
	err := t.tx.QueryRow(ctx, `INSERT INTO collab_messages (tenant_id, conversation_id, seq, sender_id, kind, body, reply_to, mentions, meta, client_id,
			thread_root, subject, priority)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8::uuid[], $9, $10, $11, $12, $13) RETURNING id::text`,
		t.TenantID, n.Conversation, seq, n.Sender, n.Kind, n.Body, n.ReplyTo, n.Mentions, n.Meta, n.ClientID,
		n.ThreadRoot, n.Subject, n.Priority).Scan(&id)
	if err != nil {
		return "", mapErr(err)
	}
	if len(n.FileIDs) > 0 {
		tag, err := t.tx.Exec(ctx, `UPDATE collab_files SET message_id = $1 WHERE id = ANY($2::uuid[]) AND conversation_id = $3
			AND message_id IS NULL AND uploader_id = $4`, id, n.FileIDs, n.Conversation, n.Sender)
		if err != nil {
			return "", mapErr(err)
		}
		if int(tag.RowsAffected()) != len(n.FileIDs) {
			return "", ErrBadFiles
		}
	}
	if _, err := t.tx.Exec(ctx, `UPDATE collab_members SET hidden = false WHERE conversation_id = $1 AND hidden`, n.Conversation); err != nil {
		return "", err
	}
	// The sender has read their own message.
	if n.Sender != nil {
		if _, err := t.tx.Exec(ctx, `UPDATE collab_members SET last_read_seq = $3, last_read_at = now()
			WHERE conversation_id = $1 AND user_id = $2 AND last_read_seq < $3`, n.Conversation, *n.Sender, seq); err != nil {
			return "", err
		}
	}
	return id, nil
}

// ErrBadReply means reply_to is not a message of this conversation.
var ErrBadReply = errors.New("reply_to is not a message in this conversation")

// ErrBadThread means thread_root is not a post of this channel that can take replies.
var ErrBadThread = errors.New("thread_root is not a post in this channel")

// ErrBadFiles means a file id is unknown, already sent or not the sender's upload.
var ErrBadFiles = errors.New("a file is unknown, already sent, or not uploaded by you to this conversation")

// EditMessage replaces the body (and, for a channel post, the subject when setSubject) of the sender's own message.
func (t *Tx) EditMessage(ctx context.Context, conv, id, sender, body string, mentions []string, subject *string, setSubject bool) error {
	tag, err := t.tx.Exec(ctx, `UPDATE collab_messages SET body = $4, mentions = $5::uuid[], edited_at = now(),
		subject = CASE WHEN $7 THEN $6 ELSE subject END
		WHERE id = $1 AND conversation_id = $2 AND sender_id = $3 AND kind = 'text' AND deleted_at IS NULL`, id, conv, sender, body, mentions, subject, setSubject)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return mapErr(err)
}

// DeleteMessage soft-deletes a message (the sender's own, or any when anyUser) and drops its files and reactions.
func (t *Tx) DeleteMessage(ctx context.Context, conv, id, sender string, anyUser bool) error {
	tag, err := t.tx.Exec(ctx, `UPDATE collab_messages SET deleted_at = now(), body = '', mentions = '{}', meta = '{}'
		WHERE id = $1 AND conversation_id = $2 AND ($4 OR sender_id = $3) AND deleted_at IS NULL AND kind <> 'system'`, id, conv, sender, anyUser)
	if err != nil {
		return mapErr(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	if _, err := t.tx.Exec(ctx, `DELETE FROM collab_files WHERE message_id = $1`, id); err != nil {
		return err
	}
	_, err = t.tx.Exec(ctx, `DELETE FROM collab_reactions WHERE message_id = $1`, id)
	return err
}

// React adds or removes the caller's emoji on a message.
func (t *Tx) React(ctx context.Context, conv, id, user, emoji string, on bool) error {
	var ok bool
	if err := t.tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM collab_messages WHERE id = $1 AND conversation_id = $2 AND deleted_at IS NULL)`,
		id, conv).Scan(&ok); err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	var err error
	if on {
		var n int
		if err = t.tx.QueryRow(ctx, `SELECT count(DISTINCT emoji) FROM collab_reactions WHERE message_id = $1`, id).Scan(&n); err != nil {
			return err
		}
		if n >= 20 {
			return ErrTooMany
		}
		_, err = t.tx.Exec(ctx, `INSERT INTO collab_reactions (tenant_id, message_id, user_id, emoji) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
			t.TenantID, id, user, emoji)
	} else {
		_, err = t.tx.Exec(ctx, `DELETE FROM collab_reactions WHERE message_id = $1 AND user_id = $2 AND emoji = $3`, id, user, emoji)
	}
	return mapErr(err)
}

// ErrTooMany means a limit was reached.
var ErrTooMany = errors.New("too many")

// SearchHit is a message found by search.
type SearchHit struct {
	Message
	Headline string `json:"headline"`
}

// Search finds messages in the caller's conversations (words, prefix match on the last word).
func (t *Tx) Search(ctx context.Context, user, q, conv string, limit int) ([]SearchHit, error) {
	words := strings.Fields(strings.Map(func(r rune) rune {
		if strings.ContainsRune(`&|!():*<>'\"`, r) {
			return ' '
		}
		return r
	}, q))
	if len(words) == 0 {
		return []SearchHit{}, nil
	}
	for i := range words {
		words[i] = "'" + words[i] + "'"
	}
	words[len(words)-1] += ":*"
	tsq := strings.Join(words, " & ")
	rows, err := t.tx.Query(ctx, `SELECT * FROM (`+msgSelect+`
		JOIN collab_members me ON me.conversation_id = m.conversation_id AND me.user_id = $1::uuid
		WHERE m.deleted_at IS NULL AND m.kind <> 'system' AND to_tsvector('simple', m.body) @@ to_tsquery('simple', $2)
		  AND ($3 = '' OR m.conversation_id = nullif($3, '')::uuid)
		ORDER BY m.created_at DESC LIMIT $4) x`, user, tsq, conv, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SearchHit{}
	for rows.Next() {
		m, err := scanMsg(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, SearchHit{Message: m, Headline: m.Body})
	}
	return out, rows.Err()
}

// ---- files --------------------------------------------------------------------

// InsertFile stores an upload (not yet sent).
func (t *Tx) InsertFile(ctx context.Context, conv, uploader, name, ctype string, data []byte, w, h *int) (FileRef, error) {
	f := FileRef{Filename: name, ContentType: ctype, Size: len(data), Width: w, Height: h}
	var n int
	if err := t.tx.QueryRow(ctx, `SELECT count(*) FROM collab_files WHERE uploader_id = $1 AND message_id IS NULL`, uploader).Scan(&n); err != nil {
		return f, err
	}
	if n >= 50 {
		return f, ErrTooMany
	}
	err := t.tx.QueryRow(ctx, `INSERT INTO collab_files (tenant_id, conversation_id, uploader_id, filename, content_type, size, width, height, content)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id::text`, t.TenantID, conv, uploader, name, ctype, len(data), w, h, data).Scan(&f.ID)
	return f, mapErr(err)
}

// File returns a file of a conversation: sent files to any member, unsent ones only to the uploader.
func (t *Tx) File(ctx context.Context, conv, id, user string) (FileRef, []byte, error) {
	var f FileRef
	var data []byte
	err := t.tx.QueryRow(ctx, `SELECT id::text, filename, content_type, size, width, height, content FROM collab_files
		WHERE id = $1 AND conversation_id = $2 AND (message_id IS NOT NULL OR uploader_id = $3)`, id, conv, user).
		Scan(&f.ID, &f.Filename, &f.ContentType, &f.Size, &f.Width, &f.Height, &data)
	return f, data, mapErr(err)
}
