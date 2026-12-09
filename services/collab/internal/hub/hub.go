// Package hub fans live updates out to the apps people have open. Each app
// holds one server-sent events stream; every frame is
//
//	data: {"type": "<event>", "data": {...}}
//
// Presence goes to everyone in the tenant; chat events go only to the members
// of the conversation. A stream whose buffer fills (a stalled client) is closed,
// and the app reconnects and reloads.
package hub

import (
	"encoding/json"
	"sync"
)

// Sub is one open stream.
type Sub struct {
	TenantID string
	UserID   string
	ConnID   string
	C        chan []byte
	once     sync.Once
	closed   chan struct{}
}

// Done is closed when the hub drops the stream.
func (s *Sub) Done() <-chan struct{} { return s.closed }

func (s *Sub) close() { s.once.Do(func() { close(s.closed) }) }

// Hub holds the open streams.
type Hub struct {
	mu   sync.RWMutex
	subs map[string]map[*Sub]struct{} // tenant -> subs
}

// Subscribe opens a stream.
func (h *Hub) Subscribe(tid, uid, connID string) *Sub {
	s := &Sub{TenantID: tid, UserID: uid, ConnID: connID, C: make(chan []byte, 256), closed: make(chan struct{})}
	h.mu.Lock()
	if h.subs == nil {
		h.subs = map[string]map[*Sub]struct{}{}
	}
	if h.subs[tid] == nil {
		h.subs[tid] = map[*Sub]struct{}{}
	}
	h.subs[tid][s] = struct{}{}
	h.mu.Unlock()
	return s
}

// Unsubscribe closes a stream.
func (h *Hub) Unsubscribe(s *Sub) {
	h.mu.Lock()
	if m := h.subs[s.TenantID]; m != nil {
		delete(m, s)
		if len(m) == 0 {
			delete(h.subs, s.TenantID)
		}
	}
	h.mu.Unlock()
	s.close()
}

// Frame encodes one event.
func Frame(typ string, data any) []byte {
	b, _ := json.Marshal(map[string]any{"type": typ, "data": data})
	return append(append([]byte("data: "), b...), '\n', '\n')
}

func (h *Hub) send(tid string, frame []byte, want func(*Sub) bool) {
	h.mu.RLock()
	var slow []*Sub
	for s := range h.subs[tid] {
		if want != nil && !want(s) {
			continue
		}
		select {
		case s.C <- frame:
		default:
			slow = append(slow, s)
		}
	}
	h.mu.RUnlock()
	for _, s := range slow {
		h.Unsubscribe(s)
	}
}

// ToTenant sends an event to every open stream of the tenant.
func (h *Hub) ToTenant(tid, typ string, data any) { h.send(tid, Frame(typ, data), nil) }

// ToUsers sends an event to the streams of the given people.
func (h *Hub) ToUsers(tid string, users []string, typ string, data any) {
	set := make(map[string]bool, len(users))
	for _, u := range users {
		set[u] = true
	}
	h.send(tid, Frame(typ, data), func(s *Sub) bool { return set[s.UserID] })
}

// ToUsersExcept sends to the given people except one stream (the typing person's own app).
func (h *Hub) ToUsersExcept(tid string, users []string, exceptUser string, typ string, data any) {
	set := make(map[string]bool, len(users))
	for _, u := range users {
		if u != exceptUser {
			set[u] = true
		}
	}
	h.send(tid, Frame(typ, data), func(s *Sub) bool { return set[s.UserID] })
}

// Count returns the number of open streams (metrics, tests).
func (h *Hub) Count() int {
	h.mu.RLock()
	defer h.mu.RUnlock()
	n := 0
	for _, m := range h.subs {
		n += len(m)
	}
	return n
}
