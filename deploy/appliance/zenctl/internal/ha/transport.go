package ha

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Everything between the three machines goes through one TLS port. Both ends show a certificate
// that `zenctl ha init` made; the witness may only vote and look.

const maxBody = 1 << 20

type handler struct {
	n      *Node
	voter  *Voter
	config *Config
}

func (h *handler) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/votes", h.any(func(w http.ResponseWriter, _ *http.Request) { reply(w, h.voter.View()) }))
	mux.HandleFunc("POST /v1/vote", h.any(func(w http.ResponseWriter, r *http.Request) {
		var q VoteRequest
		if err := json.NewDecoder(io.LimitReader(r.Body, maxBody)).Decode(&q); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if q.Candidate != r.TLS.PeerCertificates[0].Subject.CommonName {
			http.Error(w, "a machine can only ask for itself", http.StatusForbidden)
			return
		}
		v, err := h.voter.Vote(q)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		reply(w, v)
	}))
	if h.n == nil {
		return mux
	}
	mux.HandleFunc("GET /v1/status", h.any(func(w http.ResponseWriter, _ *http.Request) { reply(w, h.n.Status()) }))
	mux.HandleFunc("POST /v1/switchover", h.server(func(w http.ResponseWriter, r *http.Request) {
		if err := h.n.RequestSwitchover(); err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
		}
	}))
	mux.HandleFunc("POST /v1/takeover", h.any(func(w http.ResponseWriter, r *http.Request) {
		if r.TLS.PeerCertificates[0].Subject.CommonName != h.config.Name {
			http.Error(w, "only from the server itself", http.StatusForbidden)
			return
		}
		var q struct {
			Alone bool `json:"alone"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, maxBody)).Decode(&q); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := h.n.RequestTakeover(q.Alone); err != nil {
			http.Error(w, err.Error(), http.StatusConflict)
		}
	}))
	mux.HandleFunc("GET /v1/database", h.server(h.database))
	mux.HandleFunc("GET /v1/files", h.server(h.files))
	mux.HandleFunc("GET /v1/file", h.server(h.file))
	mux.HandleFunc("PUT /v1/file", h.server(h.putFile))
	mux.HandleFunc("GET /v1/missing", h.server(h.missing))
	mux.HandleFunc("GET /v1/image", h.server(h.image))
	return mux
}

func (h *handler) any(f http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.config.member(r.TLS.PeerCertificates[0].Subject.CommonName).Name == "" {
			http.Error(w, "not a member", http.StatusForbidden)
			return
		}
		f(w, r)
	}
}

// server lets only the two servers in: the witness must not read the data.
func (h *handler) server(f http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if m := h.config.member(r.TLS.PeerCertificates[0].Subject.CommonName); m.Name == "" || m.Witness {
			http.Error(w, "only for the servers", http.StatusForbidden)
			return
		}
		f(w, r)
	}
}

func reply(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

// database joins the caller to this server's PostgreSQL socket, for replication.
func (h *handler) database(w http.ResponseWriter, r *http.Request) {
	if !h.n.isActive() {
		http.Error(w, "this server is not at work", http.StatusConflict)
		return
	}
	db, err := net.DialTimeout("unix", h.n.sys.DBSocket(), 2*time.Second)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer db.Close()
	hj, ok := w.(http.Hijacker)
	if !ok {
		http.Error(w, "cannot take over the connection", http.StatusInternalServerError)
		return
	}
	c, buf, err := hj.Hijack()
	if err != nil {
		return
	}
	defer c.Close()
	c.SetDeadline(time.Time{})
	io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: postgresql\r\n\r\n")
	join(c, buf.Reader, db)
}

// join copies both ways until either side ends.
func join(a net.Conn, fromA io.Reader, b net.Conn) {
	done := make(chan struct{}, 2)
	go func() { io.Copy(b, fromA); done <- struct{}{} }()
	go func() { io.Copy(a, b); done <- struct{}{} }()
	<-done
}

func (h *handler) tree(w http.ResponseWriter, r *http.Request) (Tree, bool) {
	name := r.URL.Query().Get("tree")
	ts, err := h.n.sys.Trees(r.Context())
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return Tree{}, false
	}
	for _, t := range ts {
		if t.Name == name {
			return t, true
		}
	}
	http.Error(w, "no such tree", http.StatusNotFound)
	return Tree{}, false
}

func (h *handler) files(w http.ResponseWriter, r *http.Request) {
	t, ok := h.tree(w, r)
	if !ok {
		return
	}
	ns, _ := strconv.ParseInt(r.URL.Query().Get("since"), 10, 64)
	if err := t.writeList(w, time.Unix(0, ns)); err != nil {
		h.n.logf("listing %s: %v", t.Name, err)
	}
}

func (h *handler) file(w http.ResponseWriter, r *http.Request) {
	t, ok := h.tree(w, r)
	if !ok {
		return
	}
	root, err := os.OpenRoot(t.Path)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer root.Close()
	p := r.URL.Query().Get("path")
	fi, err := root.Lstat(p)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		http.Error(w, err.Error(), http.StatusUnprocessableEntity)
		return
	}
	if err != nil || !fi.Mode().IsRegular() || t.skipped(p) {
		http.Error(w, "no such file", http.StatusNotFound)
		return
	}
	f, err := openFile(root, p)
	if err != nil {
		http.Error(w, err.Error(), http.StatusUnprocessableEntity)
		return
	}
	defer f.Close()
	// The answer starts when the first piece is read. The other side can then tell a file that cannot be read from a
	// connection that broke.
	first := make([]byte, 32<<10)
	k, err := io.ReadFull(f, first)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		h.n.logf("sending %s/%s: %v", t.Name, p, err)
		http.Error(w, err.Error(), http.StatusUnprocessableEntity)
		return
	}
	w.Write(first[:k])
	http.NewResponseController(w).Flush()
	if _, err := io.Copy(w, f); err != nil {
		h.n.logf("sending %s/%s: %v", t.Name, p, err)
		panic(http.ErrAbortHandler) // so that the other side sees that it is incomplete
	}
}

// putFile takes in a file the returning server could not send before it went down. It never
// replaces one that is here, unless that is an earlier state of it: a recording copied while it was written.
func (h *handler) putFile(w http.ResponseWriter, r *http.Request) {
	t, ok := h.tree(w, r)
	if !ok {
		return
	}
	var e fileInfo
	if err := json.Unmarshal([]byte(r.Header.Get("X-File")), &e); err != nil || !validName(e.Path) || !t.Rescue || t.skipped(e.Path) {
		http.Error(w, "bad file", http.StatusBadRequest)
		return
	}
	if !h.n.isActive() {
		http.Error(w, "this server is not at work", http.StatusConflict)
		return
	}
	root, err := os.OpenRoot(t.Path)
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	defer root.Close()
	if fi, err := root.Lstat(e.Path); err == nil {
		if here, ok := describe(root, e.Path, fi); !ok || !e.after(here) {
			http.Error(w, "exists", http.StatusConflict)
			return
		}
	}
	if err := store(root, e, r.Body); err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	h.n.found(t.Name, e.Path)
}

// missing names the files this server could not copy, or cannot read. The witness does not get the list, only their
// number in the status.
func (h *handler) missing(w http.ResponseWriter, r *http.Request) { reply(w, h.n.Missing()) }

func validName(p string) bool { return p != "" && p != "." && filepath.IsLocal(p) }

func (h *handler) image(w http.ResponseWriter, r *http.Request) {
	ref := r.URL.Query().Get("ref")
	want, err := h.n.sys.Images(r.Context())
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	if _, ok := want[ref]; !ok {
		http.Error(w, "not an image of this stack", http.StatusNotFound)
		return
	}
	if err := h.n.sys.SaveImage(r.Context(), ref, w); err != nil {
		h.n.logf("sending image %s: %v", ref, err)
		panic(http.ErrAbortHandler) // so that the other side sees that it is incomplete
	}
}

// Peer is another machine of the three, seen from here.
type Peer struct {
	member Member
	tls    *tls.Config
	http   *http.Client
}

func newPeer(m Member, t *tls.Config) *Peer {
	return &Peer{member: m, tls: t, http: &http.Client{Transport: &http.Transport{
		TLSClientConfig: t, MaxIdleConnsPerHost: 4, IdleConnTimeout: 30 * time.Second,
		DialContext:           (&net.Dialer{Timeout: 2 * time.Second, KeepAlive: 5 * time.Second}).DialContext,
		TLSHandshakeTimeout:   3 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
	}}}
}

func (p *Peer) do(ctx context.Context, method, path string, q url.Values, header http.Header, body io.Reader) (*http.Response, error) {
	u := "https://" + p.member.Address + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	r, err := http.NewRequestWithContext(ctx, method, u, body)
	if err != nil {
		return nil, err
	}
	for k, v := range header {
		r.Header[k] = v
	}
	res, err := p.http.Do(r)
	if err != nil {
		return nil, err
	}
	if res.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 500))
		res.Body.Close()
		if res.StatusCode == http.StatusNotFound {
			return nil, errGone
		}
		if res.StatusCode == http.StatusUnprocessableEntity {
			return nil, unreadable{errors.New(strings.TrimSpace(string(b)))}
		}
		return nil, fmt.Errorf("%s: %s", p.member.Name, strings.TrimSpace(string(b)))
	}
	return res, nil
}

func (p *Peer) json(ctx context.Context, method, path string, in, out any) error {
	var body io.Reader
	if in != nil {
		b, err := json.Marshal(in)
		if err != nil {
			return err
		}
		body = strings.NewReader(string(b))
	}
	res, err := p.do(ctx, method, path, nil, nil, body)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if out == nil {
		return nil
	}
	return json.NewDecoder(io.LimitReader(res.Body, maxBody)).Decode(out)
}

func (p *Peer) Vote(ctx context.Context, q VoteRequest) (Vote, error) {
	var v Vote
	return v, p.json(ctx, "POST", "/v1/vote", q, &v)
}

func (p *Peer) Votes(ctx context.Context) (Vote, error) {
	var v Vote
	return v, p.json(ctx, "GET", "/v1/votes", nil, &v)
}

func (p *Peer) Status(ctx context.Context) (Status, error) {
	var s Status
	return s, p.json(ctx, "GET", "/v1/status", nil, &s)
}

func (p *Peer) Switchover(ctx context.Context) error {
	return p.json(ctx, "POST", "/v1/switchover", struct{}{}, nil)
}

func (p *Peer) List(ctx context.Context, tree string, since time.Time) ([]fileInfo, error) {
	q := url.Values{"tree": {tree}}
	if !since.IsZero() {
		q.Set("since", strconv.FormatInt(since.UnixNano(), 10))
	}
	res, err := p.do(ctx, "GET", "/v1/files", q, nil, nil)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	return readList(res.Body)
}

func (p *Peer) Open(ctx context.Context, tree, path string) (io.ReadCloser, error) {
	res, err := p.do(ctx, "GET", "/v1/file", url.Values{"tree": {tree}, "path": {path}}, nil, nil)
	if err != nil {
		return nil, err
	}
	return res.Body, nil
}

func (p *Peer) send(ctx context.Context, tree string, e fileInfo, body io.Reader) error {
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	res, err := p.do(ctx, "PUT", "/v1/file", url.Values{"tree": {tree}}, http.Header{"X-File": {string(b)}}, body)
	if err != nil {
		return err
	}
	return res.Body.Close()
}

// Missing are the files the server could not copy, or cannot read. A server from before this has none.
func (p *Peer) Missing(ctx context.Context) ([]MissingFile, error) {
	res, err := p.do(ctx, "GET", "/v1/missing", nil, nil, nil)
	if errors.Is(err, errGone) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var m []MissingFile
	return m, json.NewDecoder(res.Body).Decode(&m)
}

func (p *Peer) image(ctx context.Context, ref string) (io.ReadCloser, error) {
	res, err := p.do(ctx, "GET", "/v1/image", url.Values{"ref": {ref}}, nil, nil)
	if err != nil {
		return nil, err
	}
	return res.Body, nil
}

// dialDatabase opens a connection to the other server's PostgreSQL.
func (p *Peer) dialDatabase(ctx context.Context) (net.Conn, *bufio.Reader, error) {
	d := tls.Dialer{NetDialer: &net.Dialer{Timeout: 2 * time.Second, KeepAlive: 5 * time.Second}, Config: p.tls}
	c, err := d.DialContext(ctx, "tcp", p.member.Address)
	if err != nil {
		return nil, nil, err
	}
	c.SetDeadline(time.Now().Add(5 * time.Second))
	fmt.Fprintf(c, "GET /v1/database HTTP/1.1\r\nHost: %s\r\nConnection: Upgrade\r\nUpgrade: postgresql\r\n\r\n", p.member.Name)
	r := bufio.NewReader(c)
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		c.Close()
		return nil, nil, err
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		b, _ := io.ReadAll(io.LimitReader(res.Body, 500))
		c.Close()
		return nil, nil, fmt.Errorf("%s: %s", p.member.Name, strings.TrimSpace(string(b)))
	}
	c.SetDeadline(time.Time{})
	return c, r, nil
}

// serveDatabase listens on a Unix socket that only the standby's PostgreSQL can reach and joins
// each connection to the other server's PostgreSQL. No database port is open on the network.
func (p *Peer) serveDatabase(ctx context.Context, socket string, uid int) error {
	os.Remove(socket)
	l, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	if err := errors.Join(os.Chmod(socket, 0o600), os.Chown(socket, uid, uid)); err != nil {
		l.Close()
		return err
	}
	go func() { <-ctx.Done(); l.Close() }()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				far, r, err := p.dialDatabase(ctx)
				if err != nil {
					return // PostgreSQL logs that it cannot connect and tries again
				}
				defer far.Close()
				stop := context.AfterFunc(ctx, func() { far.Close(); c.Close() })
				defer stop()
				join(far, r, c)
			}()
		}
	}()
	return nil
}

// Dial reaches a machine of the pair, this one included, for the commands of an operator.
func Dial(root string, cfg *Config, name string) (*Peer, error) {
	_, client, err := tlsConfigs(root)
	if err != nil {
		return nil, err
	}
	return newPeer(cfg.member(name), client(name)), nil
}

// Takeover tells a server to go on with the copy it has. Only the server itself may say so.
func (p *Peer) Takeover(ctx context.Context, alone bool) error {
	return p.json(ctx, "POST", "/v1/takeover", map[string]bool{"alone": alone}, nil)
}
