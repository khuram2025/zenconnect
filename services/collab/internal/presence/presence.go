// Package presence computes each person's presence from four sources:
//
//   - the status they picked (auto, available, busy, dnd, away, appear offline),
//     with an optional expiry and a status message;
//   - the apps they have open (web console, desktop, Chrome extension, Android),
//     each holding a live stream, and whether those apps report the person idle;
//   - the calls on their extension (zc.<tid>.call.*): ringing, on a call, on hold;
//   - their contact-centre state from the ACD (zc.<tid>.agent.state_changed):
//     wrap-up, away with a reason, reserved (a contact is ringing them);
//   - whether their extension has a phone signed in (registered) at the phone
//     system (zc.<tid>.pbx.registration.changed, seeded by pbx.cmd.registrations),
//     so a person with only a desk phone or softphone still shows as reachable.
//
// Every extension of the tenant also has a line view (BLF: idle, ringing, on a
// call, on hold, and registered or not), with or without a person behind it.
//
// The engine keeps live state in memory (one collab instance per appliance) and
// calls OnChange with the public view whenever what others see changes.
package presence

import (
	"context"
	"encoding/json"
	"log/slog"
	"sort"
	"sync"
	"time"
)

// Availability is the coloured dot: what others can expect.
const (
	Available = "available"
	Busy      = "busy"
	DND       = "dnd"
	Away      = "away"
	Offline   = "offline"
)

// Activities refine the dot: why the person is busy or away.
const (
	ActOnCall  = "on_call"
	ActOnHold  = "on_hold"
	ActRinging = "ringing"
	ActWrapUp  = "wrap_up"
	ActIdle    = "idle"
	ActBreak   = "break" // ACD away with a reason
)

// Statuses a person can pick. Auto follows the apps and the phone.
var Statuses = []string{"auto", Available, Busy, DND, Away, Offline}

// ValidStatus reports whether s is a pickable status.
func ValidStatus(s string) bool {
	for _, v := range Statuses {
		if v == s {
			return true
		}
	}
	return false
}

// Clients are the app kinds that hold a stream.
var Clients = []string{"web", "desktop", "chrome", "android", "ios", "other"}

// NormalizeClient maps unknown client names to "other".
func NormalizeClient(c string) string {
	for _, v := range Clients {
		if v == c {
			return c
		}
	}
	return "other"
}

// Manual is what the person picked, as stored in collab_profiles.
type Manual struct {
	Status       string     `json:"status"`
	StatusUntil  *time.Time `json:"status_until"`
	Message      string     `json:"message"`
	MessageEmoji string     `json:"message_emoji"`
	MessageUntil *time.Time `json:"message_until"`
}

// Person is a web user of the tenant, as loaded from the database.
type Person struct {
	UserID    string
	Name      string
	Extension string
	Manual    Manual
}

// AgentStatus is an ACD agent's current state, keyed by the agent's web user.
type AgentStatus struct {
	UserID    string
	Extension string
	State     string
	Reason    string
	Since     time.Time
}

// Loader reads a tenant's people and ACD agent states.
type Loader interface {
	LoadPresenceTenant(ctx context.Context, tenantID string) ([]Person, []AgentStatus, error)
}

// ExtensionLoader is optionally implemented by a Loader: it lists every extension of the tenant,
// including ones nobody signs in with, so calls to them show on their line too.
type ExtensionLoader interface {
	LoadExtensions(ctx context.Context, tenantID string) ([]string, error)
}

// View is the presence of one person as others see it.
type View struct {
	UserID       string     `json:"user_id"`
	Extension    *string    `json:"extension"`
	Availability string     `json:"availability"`
	Activity     *string    `json:"activity"`
	Label        string     `json:"label"`
	Status       string     `json:"status"`
	StatusUntil  *time.Time `json:"status_until"`
	Message      *string    `json:"message"`
	MessageEmoji *string    `json:"message_emoji"`
	MessageUntil *time.Time `json:"message_until"`
	AgentState   *string    `json:"agent_state"`
	AgentReason  *string    `json:"agent_reason"`
	Clients      []string   `json:"clients"`
	OnCallSince  *time.Time `json:"on_call_since"`
	// PhoneOnline: a phone (desk phone, softphone, app) is registered on the person's extension;
	// null when the person has no extension or the phone system has not said yet.
	PhoneOnline *bool      `json:"phone_online"`
	Since       time.Time  `json:"since"`
	LastSeenAt  *time.Time `json:"last_seen_at"`
}

func (v View) key() string {
	c := v
	c.Since = time.Time{}
	c.LastSeenAt = nil
	b, _ := json.Marshal(c)
	return string(b)
}

// ExtensionView is the line state of an extension (BLF), for extensions with or without a person.
type ExtensionView struct {
	Extension string     `json:"extension"`
	State     string     `json:"state"` // idle, ringing, on_call, on_hold
	UserID    *string    `json:"user_id"`
	Since     *time.Time `json:"since"`
	// Registered: a phone is signed in on this extension; null while the phone system has not said.
	Registered *bool `json:"registered"`
}

// Registrations asks the phone system which extensions of a tenant have a phone registered.
type Registrations func(ctx context.Context, tenantID string) ([]string, error)

type conn struct {
	client string
	idle   bool
}

type user struct {
	Person
	conns    map[string]*conn
	lastSeen time.Time
	agent    *AgentStatus
	last     View
	lastKey  string
}

type leg struct {
	phase string // ringing, talking, held
	since time.Time
}

type tenant struct {
	loadedAt time.Time
	users    map[string]*user
	byExt    map[string]string          // extension -> user id
	exts     map[string]bool            // every extension of the tenant (when the loader lists them)
	calls    map[string]map[string]*leg // extension -> call id -> leg
	extLast  map[string]string          // extension -> last BLF state sent
	pending  map[string]*AgentStatus    // ACD states for extensions not yet known
	reg      map[string]bool            // extension -> a phone is registered (only entries the phone system told us)
	regKnown bool                       // a full registration list arrived: missing extensions are unregistered
}

// Engine is the presence engine.
type Engine struct {
	Loader Loader
	Log    *slog.Logger
	// OnChange receives a person's new public view.
	OnChange func(tenantID string, v View)
	// OnExtension receives an extension's new call state (BLF).
	OnExtension func(tenantID string, v ExtensionView)
	Now         func() time.Time
	// Grace keeps a person online this long after their last app disconnects (reconnects, page loads).
	Grace time.Duration
	// Registrations, when set, seeds registration states when a tenant is first loaded and on Resync.
	Registrations Registrations

	mu      sync.Mutex
	tenants map[string]*tenant
}

func (e *Engine) now() time.Time {
	if e.Now != nil {
		return e.Now()
	}
	return time.Now().UTC()
}

func (e *Engine) grace() time.Duration {
	if e.Grace > 0 {
		return e.Grace
	}
	return 20 * time.Second
}

// isExtension reports whether ext is one of the tenant's extensions (mu held).
func (t *tenant) isExtension(ext string) bool {
	_, person := t.byExt[ext]
	return person || t.exts[ext]
}

// ensure loads the tenant on first use (mu held).
func (e *Engine) ensure(ctx context.Context, tid string) (*tenant, error) {
	if e.tenants == nil {
		e.tenants = map[string]*tenant{}
	}
	t := e.tenants[tid]
	if t != nil {
		return t, nil
	}
	t = &tenant{users: map[string]*user{}, byExt: map[string]string{}, calls: map[string]map[string]*leg{}, extLast: map[string]string{}, pending: map[string]*AgentStatus{}, reg: map[string]bool{}}
	if err := e.load(ctx, tid, t); err != nil {
		return nil, err
	}
	e.tenants[tid] = t
	if e.Registrations != nil {
		// Asked outside the lock: the phone system may be slow or absent.
		go e.syncRegistrations(context.WithoutCancel(ctx), tid)
	}
	return t, nil
}

func (e *Engine) syncRegistrations(ctx context.Context, tid string) {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	exts, err := e.Registrations(ctx, tid)
	if err != nil {
		if e.Log != nil {
			e.Log.Info("registrations unavailable", "tenant", tid, "err", err)
		}
		return
	}
	e.SetRegistrations(tid, exts)
}

// Resync asks the phone system again for every loaded tenant (missed events, restarts).
func (e *Engine) Resync(ctx context.Context) {
	if e.Registrations == nil {
		return
	}
	e.mu.Lock()
	tids := make([]string, 0, len(e.tenants))
	for tid := range e.tenants {
		tids = append(tids, tid)
	}
	e.mu.Unlock()
	for _, tid := range tids {
		e.syncRegistrations(ctx, tid)
	}
}

// SetRegistrations replaces a tenant's registration states with a full list of registered extensions.
func (e *Engine) SetRegistrations(tid string, registered []string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	t := e.tenants[tid]
	if t == nil {
		return
	}
	next := make(map[string]bool, len(registered))
	for _, ext := range registered {
		next[ext] = true
	}
	changed := map[string]bool{}
	for ext, on := range t.reg {
		if on != next[ext] {
			changed[ext] = true
		}
	}
	for ext := range next {
		if !t.reg[ext] || !t.regKnown {
			changed[ext] = true
		}
	}
	if !t.regKnown {
		// Every person's phone goes from unknown to known.
		for _, u := range t.users {
			if u.Extension != "" {
				changed[u.Extension] = true
			}
		}
	}
	t.reg, t.regKnown = next, true
	for ext := range changed {
		e.emitExt(tid, t, ext)
		if u := t.users[t.byExt[ext]]; u != nil {
			e.emit(tid, t, u)
		}
	}
}

// registered is an extension's registration state, nil while unknown (mu held).
func (t *tenant) registered(ext string) *bool {
	if ext == "" {
		return nil
	}
	on, ok := t.reg[ext]
	if !ok && !t.regKnown {
		return nil
	}
	return &on
}

func (e *Engine) load(ctx context.Context, tid string, t *tenant) error {
	people, agents, err := e.Loader.LoadPresenceTenant(ctx, tid)
	if err != nil {
		return err
	}
	if xl, ok := e.Loader.(ExtensionLoader); ok {
		list, err := xl.LoadExtensions(ctx, tid)
		if err != nil {
			return err
		}
		t.exts = make(map[string]bool, len(list))
		for _, x := range list {
			t.exts[x] = true
		}
	}
	seen := map[string]bool{}
	t.byExt = map[string]string{}
	for _, p := range people {
		seen[p.UserID] = true
		u := t.users[p.UserID]
		if u == nil {
			u = &user{conns: map[string]*conn{}}
			t.users[p.UserID] = u
		}
		u.Person = p
		if p.Extension != "" {
			t.byExt[p.Extension] = p.UserID
		}
	}
	for id := range t.users {
		if !seen[id] {
			delete(t.users, id)
		}
	}
	for i := range agents {
		a := agents[i]
		if u := t.users[a.UserID]; u != nil {
			if u.agent == nil || !a.Since.Before(u.agent.Since) {
				u.agent = &a
			}
		}
	}
	for ext, a := range t.pending {
		if u := t.users[t.byExt[ext]]; u != nil {
			u.agent = a
			delete(t.pending, ext)
		}
	}
	t.loadedAt = e.now()
	// People seen for the first time start from their current view without an event.
	for _, u := range t.users {
		if u.lastKey == "" {
			u.last = e.compute(t, u)
			u.lastKey = u.last.key()
		}
	}
	return nil
}

// Reload re-reads a tenant's people (new users, renamed users, changed extensions).
func (e *Engine) Reload(ctx context.Context, tid string) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	t, err := e.ensure(ctx, tid)
	if err != nil {
		return err
	}
	if e.now().Sub(t.loadedAt) < time.Second {
		return nil
	}
	if err := e.load(ctx, tid, t); err != nil {
		return err
	}
	e.emitAll(tid, t)
	return nil
}

// userFor finds a person, reloading the tenant once if they are new.
func (e *Engine) userFor(ctx context.Context, tid, uid string) (*tenant, *user, error) {
	t, err := e.ensure(ctx, tid)
	if err != nil {
		return nil, nil, err
	}
	u := t.users[uid]
	if u == nil && e.now().Sub(t.loadedAt) > 2*time.Second {
		if err := e.load(ctx, tid, t); err != nil {
			return nil, nil, err
		}
		u = t.users[uid]
	}
	return t, u, nil
}

// Connect records an open app stream. It returns false when the user is unknown.
func (e *Engine) Connect(ctx context.Context, tid, uid, connID, client string) (bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	t, u, err := e.userFor(ctx, tid, uid)
	if err != nil || u == nil {
		return false, err
	}
	u.conns[connID] = &conn{client: NormalizeClient(client)}
	u.lastSeen = e.now()
	e.emit(tid, t, u)
	return true, nil
}

// Disconnect forgets an app stream. The person stays online for the grace period.
func (e *Engine) Disconnect(tid, uid, connID string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	t := e.tenants[tid]
	if t == nil {
		return
	}
	u := t.users[uid]
	if u == nil {
		return
	}
	delete(u.conns, connID)
	u.lastSeen = e.now()
	e.emit(tid, t, u)
}

// SetIdle marks one app (connID) or all of a person's apps (connID == "") idle or active.
func (e *Engine) SetIdle(ctx context.Context, tid, uid, connID string, idle bool) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	t, u, err := e.userFor(ctx, tid, uid)
	if err != nil || u == nil {
		return err
	}
	for id, c := range u.conns {
		if connID == "" || id == connID {
			c.idle = idle
		}
	}
	u.lastSeen = e.now()
	e.emit(tid, t, u)
	return nil
}

// SetManual applies a status the person picked (already stored).
func (e *Engine) SetManual(ctx context.Context, tid, uid string, m Manual) error {
	e.mu.Lock()
	defer e.mu.Unlock()
	t, u, err := e.userFor(ctx, tid, uid)
	if err != nil || u == nil {
		return err
	}
	u.Manual = m
	e.emit(tid, t, u)
	return nil
}

// Get returns one person's public view.
func (e *Engine) Get(ctx context.Context, tid, uid string) (View, bool, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	t, u, err := e.userFor(ctx, tid, uid)
	if err != nil || u == nil {
		return View{}, false, err
	}
	return e.view(t, u), true, nil
}

// List returns every person's public view and the line state of extensions that are busy or
// whose registration is known (registered ones, and ones that signed out while collab watched).
// Extensions not listed are idle, and unregistered when RegistrationsKnown says so.
func (e *Engine) List(ctx context.Context, tid string) ([]View, []ExtensionView, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	t, err := e.ensure(ctx, tid)
	if err != nil {
		return nil, nil, err
	}
	out := make([]View, 0, len(t.users))
	for _, u := range t.users {
		out = append(out, e.view(t, u))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].UserID < out[j].UserID })
	var exts []ExtensionView
	for ext := range t.calls {
		if v := e.extView(t, ext); v.State != "idle" {
			exts = append(exts, v)
		}
	}
	for ext := range t.reg {
		if v := e.extView(t, ext); v.State == "idle" {
			exts = append(exts, v)
		}
	}
	sort.Slice(exts, func(i, j int) bool { return exts[i].Extension < exts[j].Extension })
	return out, exts, nil
}

// RegistrationsKnown reports whether the phone system gave a full registration list for the tenant.
func (e *Engine) RegistrationsKnown(tid string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	t := e.tenants[tid]
	return t != nil && t.regKnown
}

// Line returns the line state of one extension (idle, unregistered or unknown when never seen).
func (e *Engine) Line(ctx context.Context, tid, ext string) (ExtensionView, error) {
	e.mu.Lock()
	defer e.mu.Unlock()
	t, err := e.ensure(ctx, tid)
	if err != nil {
		return ExtensionView{}, err
	}
	return e.extView(t, ext), nil
}

// Online reports whether a person has at least one app open (for notifications).
func (e *Engine) Online(tid, uid string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if t := e.tenants[tid]; t != nil {
		if u := t.users[uid]; u != nil {
			return len(u.conns) > 0
		}
	}
	return false
}

// Tick expires picked statuses and messages and ends grace periods. Call it every few seconds.
func (e *Engine) Tick() {
	e.mu.Lock()
	defer e.mu.Unlock()
	now := e.now()
	for tid, t := range e.tenants {
		for _, u := range t.users {
			if u.Manual.StatusUntil != nil && !now.Before(*u.Manual.StatusUntil) {
				u.Manual.Status, u.Manual.StatusUntil = "auto", nil
			}
			if u.Manual.MessageUntil != nil && !now.Before(*u.Manual.MessageUntil) {
				u.Manual.Message, u.Manual.MessageEmoji, u.Manual.MessageUntil = "", "", nil
			}
			e.emit(tid, t, u)
		}
		// Calls that never ended (missed events) are dropped after 12 hours.
		for ext, calls := range t.calls {
			for id, l := range calls {
				if now.Sub(l.since) > 12*time.Hour {
					delete(calls, id)
				}
			}
			e.emitExt(tid, t, ext)
		}
	}
}

func (e *Engine) emitAll(tid string, t *tenant) {
	for _, u := range t.users {
		e.emit(tid, t, u)
	}
}

// emit sends the view when what others see changed (mu held).
func (e *Engine) emit(tid string, t *tenant, u *user) {
	v := e.view(t, u)
	k := v.key()
	if k == u.lastKey {
		return
	}
	u.last, u.lastKey = v, k
	if e.OnChange != nil {
		e.OnChange(tid, v)
	}
}

func (e *Engine) emitExt(tid string, t *tenant, ext string) {
	v := e.extView(t, ext)
	key := v.State + "|" + regKey(v.Registered)
	last, seen := t.extLast[ext]
	if seen && last == key || !seen && key == "idle|"+regKey(t.registeredDefault()) {
		return
	}
	t.extLast[ext] = key
	if v.State == "idle" {
		if len(t.calls[ext]) == 0 {
			delete(t.calls, ext)
		}
	}
	if e.OnExtension != nil {
		e.OnExtension(tid, v)
	}
}

func regKey(b *bool) string {
	switch {
	case b == nil:
		return "?"
	case *b:
		return "on"
	}
	return "off"
}

// registeredDefault is the registration state of an extension the phone system never named.
func (t *tenant) registeredDefault() *bool {
	if !t.regKnown {
		return nil
	}
	f := false
	return &f
}

func ptrEq(a, b *string) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}

func sp(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// callState is the strongest call phase on an extension: on_call > on_hold > ringing.
func callState(calls map[string]*leg) (string, *time.Time) {
	best, rank := "idle", 0
	var since *time.Time
	for _, l := range calls {
		r, s := 0, ""
		switch l.phase {
		case "talking":
			r, s = 3, ActOnCall
		case "held":
			r, s = 2, ActOnHold
		case "ringing":
			r, s = 1, ActRinging
		}
		if r > rank || (r == rank && since != nil && l.since.Before(*since)) {
			ls := l.since
			best, rank, since = s, r, &ls
		}
	}
	return best, since
}

func (e *Engine) extView(t *tenant, ext string) ExtensionView {
	st, since := callState(t.calls[ext])
	return ExtensionView{Extension: ext, State: st, UserID: sp(t.byExt[ext]), Since: since, Registered: t.registered(ext)}
}

var reasonLabel = map[string]string{
	"break": "On a break", "lunch": "At lunch", "prayer": "At prayer", "meeting": "In a meeting", "training": "In training",
	"offline": "Away", "personal": "Away",
}

// view computes the public presence of a person (mu held), keeping the time the
// dot last changed.
func (e *Engine) view(t *tenant, u *user) View {
	v := e.compute(t, u)
	if u.lastKey != "" && v.Availability == u.last.Availability && ptrEq(v.Activity, u.last.Activity) {
		v.Since = u.last.Since
	}
	return v
}

func (e *Engine) compute(t *tenant, u *user) View {
	now := e.now()
	m := u.Manual
	status := m.Status
	if status == "" || (m.StatusUntil != nil && !now.Before(*m.StatusUntil)) {
		status, m.StatusUntil = "auto", nil
	}
	if m.MessageUntil != nil && !now.Before(*m.MessageUntil) {
		m.Message, m.MessageEmoji, m.MessageUntil = "", "", nil
	}
	v := View{
		UserID: u.UserID, Extension: sp(u.Extension), Status: status, StatusUntil: m.StatusUntil,
		Message: sp(m.Message), MessageEmoji: sp(m.MessageEmoji), MessageUntil: m.MessageUntil,
		Clients: []string{}, Since: now, PhoneOnline: t.registered(u.Extension),
	}
	if !u.lastSeen.IsZero() {
		ls := u.lastSeen
		v.LastSeenAt = &ls
	}
	if u.agent != nil && u.agent.State != "logged_out" {
		v.AgentState = sp(u.agent.State)
		v.AgentReason = sp(u.agent.Reason)
	}
	connected := len(u.conns) > 0 || (!u.lastSeen.IsZero() && now.Sub(u.lastSeen) < e.grace())
	phone := v.PhoneOnline != nil && *v.PhoneOnline
	allIdle := len(u.conns) > 0
	seen := map[string]bool{}
	for _, c := range u.conns {
		if !c.idle {
			allIdle = false
		}
		if !seen[c.client] {
			seen[c.client] = true
			v.Clients = append(v.Clients, c.client)
		}
	}
	sort.Strings(v.Clients)

	call, callSince := "idle", (*time.Time)(nil)
	if u.Extension != "" {
		call, callSince = callState(t.calls[u.Extension])
	}
	agent := ""
	if v.AgentState != nil {
		agent = *v.AgentState
	}
	set := func(av, act, label string) {
		v.Availability, v.Activity, v.Label = av, sp(act), label
	}

	switch {
	case status == Offline:
		set(Offline, "", "Offline")
		v.Clients = []string{}
		v.AgentState, v.AgentReason, v.LastSeenAt, v.PhoneOnline = nil, nil, nil, nil
		return v
	case call == ActOnCall || call == ActOnHold:
		av := Busy
		if status == DND {
			av = DND
		}
		if call == ActOnHold {
			set(av, ActOnHold, "On hold")
		} else {
			set(av, ActOnCall, "On a call")
		}
		v.OnCallSince = callSince
	case status == DND:
		set(DND, "", "Do not disturb")
	case call == ActRinging || agent == "reserved":
		set(Available, ActRinging, "Ringing")
	case agent == "on_call":
		set(Busy, ActOnCall, "On a call")
	case status == Busy:
		set(Busy, "", "Busy")
	case agent == "wrap_up":
		set(Busy, ActWrapUp, "Wrap-up")
	case status == Away:
		set(Away, "", "Be right back")
	case agent == "away":
		label := "Away"
		if v.AgentReason != nil {
			if l, ok := reasonLabel[*v.AgentReason]; ok {
				label = l
			} else {
				label = "Away: " + *v.AgentReason
			}
		}
		set(Away, ActBreak, label)
	case status == Available:
		set(Available, "", "Available")
	case !connected && !phone:
		set(Offline, "", "Offline")
	case !connected:
		// No app open, but a desk phone or softphone is signed in on the extension.
		set(Available, "", "Available on phone")
	case allIdle:
		set(Away, ActIdle, "Away")
	default:
		set(Available, "", "Available")
	}
	return v
}
