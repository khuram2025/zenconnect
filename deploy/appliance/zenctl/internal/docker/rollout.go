package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/rollout"
)

// Service names with a role of their own in a rollout. A stack without them (the packaging
// tests' small one) has no calls and no gate.
const (
	svcPBX  = "freeswitch"
	svcEdge = "kamailio"
	svcMeet = "livekit"
)

// kamcmd ends with 0 also when Kamailio says no: read what it prints ("error: 500 - ...").
const kamcmd = "kamcmd -s unix:/run/kamailio/kamailio_ctl"

// settle is how long a replaced service must keep running before it counts as good. Services
// without a health check would otherwise pass while they crash and restart.
const settle = 3 * time.Second

type container struct {
	ID      string
	Service string
	Image   string // image ID
	Ref     string // the image name it was created from
	Hash    string // compose's hash of the service's settings
	State   string
	Health  string // "" without a health check
	Restart int
}

// containers returns the project's containers by service.
func (c *Compose) containers(ctx context.Context) (map[string]container, error) {
	var ids bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &ids}, "ps", "-aq", "--no-trunc",
		"--filter", "label=com.docker.compose.project="+c.Cfg.Project,
		"--filter", "label=com.docker.compose.oneoff=False"); err != nil {
		return nil, err
	}
	out := map[string]container{}
	list := strings.Fields(ids.String())
	if len(list) == 0 {
		return out, nil
	}
	var b bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &b}, append([]string{"inspect"}, list...)...); err != nil {
		return nil, err
	}
	var all []struct {
		ID           string `json:"Id"`
		Image        string
		RestartCount int
		State        struct {
			Status string
			Health *struct{ Status string }
		}
		Config struct {
			Image  string
			Labels map[string]string
		}
	}
	if err := json.Unmarshal(b.Bytes(), &all); err != nil {
		return nil, err
	}
	for _, x := range all {
		h := container{ID: x.ID, Service: x.Config.Labels["com.docker.compose.service"], Image: x.Image, Ref: x.Config.Image,
			Hash: x.Config.Labels["com.docker.compose.config-hash"], State: x.State.Status, Restart: x.RestartCount}
		if x.State.Health != nil {
			h.Health = x.State.Health.Status
		}
		out[h.Service] = h
	}
	return out, nil
}

// hashes is compose's settings hash per service, with other image names when images is given.
func (c *Compose) hashes(ctx context.Context, images map[string]string) (map[string]string, error) {
	args := c.composeArgs()
	if len(images) > 0 {
		type svc struct {
			Image string `json:"image"`
		}
		o := map[string]map[string]svc{"services": {}}
		for n, i := range images {
			o["services"][n] = svc{i}
		}
		b, err := json.Marshal(o)
		if err != nil {
			return nil, err
		}
		f, err := os.CreateTemp("", "zenctl-images-*.json")
		if err != nil {
			return nil, err
		}
		defer os.Remove(f.Name())
		if _, err := f.Write(b); err != nil {
			f.Close()
			return nil, err
		}
		if err := f.Close(); err != nil {
			return nil, err
		}
		args = append(args, "-f", f.Name())
	}
	var b bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &b}, append(args, "config", "--hash", "*")...); err != nil {
		return nil, err
	}
	out := map[string]string{}
	for _, line := range strings.Split(b.String(), "\n") {
		if n, h, ok := strings.Cut(strings.TrimSpace(line), " "); ok {
			out[n] = strings.TrimSpace(h)
		}
	}
	return out, nil
}

func (c *Compose) imageID(ctx context.Context, ref string) (string, error) {
	var b bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &b}, "image", "inspect", "--format", "{{.Id}}", ref); err != nil {
		return "", fmt.Errorf("image %s is not on this host: %w", ref, err)
	}
	return strings.TrimSpace(b.String()), nil
}

// Services compares what runs with what the compose files and local images ask for. A release
// gives every image a new name; a service whose image and settings are otherwise the same is
// not changed.
func (c *Compose) Services(ctx context.Context) ([]rollout.Service, error) {
	model, err := c.model(ctx)
	if err != nil {
		return nil, err
	}
	have, err := c.containers(ctx)
	if err != nil {
		return nil, err
	}
	same := map[string]string{} // the names the running containers were created with
	for n := range model.Services {
		if h, ok := have[n]; ok {
			same[n] = h.Ref
		}
	}
	want, err := c.hashes(ctx, same)
	if err != nil {
		return nil, err
	}
	var out []rollout.Service
	for n, m := range model.Services {
		h, ok := have[n]
		s := rollout.Service{Name: n, Running: ok && h.State == "running"}
		id, err := c.imageID(ctx, m.Image)
		if err != nil {
			return nil, err
		}
		switch {
		case !ok:
			s.Changed, s.Why = true, "new"
		case h.Image != id && h.Hash != want[n]:
			s.Changed, s.Why = true, "new image and settings"
		case h.Image != id:
			s.Changed, s.Why = true, "new image"
		case h.Hash != want[n]:
			s.Changed, s.Why = true, "new settings"
		}
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// Replace recreates the services side by side, the database and message bus before the ones
// that use them. New calls may be waiting meanwhile, so it asks the health checks itself every
// half second instead of leaving it to Docker, which looks every 5 to 10 seconds.
func (c *Compose) Replace(ctx context.Context, services []string, wait time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	var data, rest []string
	for _, s := range services {
		switch s {
		case "postgres", "valkey", "nats":
			data = append(data, s)
		default:
			rest = append(rest, s)
		}
	}
	for _, group := range [][]string{data, rest} {
		errs := make(chan error, len(group))
		for _, s := range group {
			go func() { errs <- c.replaceOne(ctx, s) }()
		}
		var err error
		for range group {
			err = errors.Join(err, <-errs)
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (c *Compose) replaceOne(ctx context.Context, service string) error {
	if err := c.docker(ctx, ioSpec{}, c.composeArgs("up", "-d", "--no-build", "--pull", "never", "--no-deps",
		"--force-recreate", service)...); err != nil {
		return err
	}
	probe, id, err := c.healthProbe(ctx, service)
	if err != nil {
		return err
	}
	steady := time.Now()
	for {
		have, err := c.containers(ctx)
		if err != nil {
			return err
		}
		if h := have[service]; h.State != "running" || h.Restart > 0 {
			return fmt.Errorf("%s does not stay up (%s, restarted %d times); see docker compose logs %s", service, h.State, h.Restart, service)
		}
		if len(probe) == 0 {
			if time.Since(steady) >= settle {
				return nil
			}
		} else if exec.CommandContext(ctx, "docker", append([]string{"exec", id}, probe...)...).Run() == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%s did not become healthy: %w", service, ctx.Err())
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// healthProbe is the command of the running container's own health check (none: empty).
func (c *Compose) healthProbe(ctx context.Context, service string) (probe []string, id string, err error) {
	var b bytes.Buffer
	if err := c.docker(ctx, ioSpec{stdout: &b}, c.composeArgs("ps", "-q", "--no-trunc", service)...); err != nil {
		return nil, "", err
	}
	id = strings.TrimSpace(b.String())
	b.Reset()
	if err := c.docker(ctx, ioSpec{stdout: &b}, "inspect", "--format", "{{with .Config.Healthcheck}}{{json .Test}}{{end}}", id); err != nil {
		return nil, "", err
	}
	var test []string
	if s := strings.TrimSpace(b.String()); s != "" && s != "null" {
		if err := json.Unmarshal([]byte(s), &test); err != nil {
			return nil, "", err
		}
	}
	return probeCommand(test), id, nil
}

// probeCommand turns a health check's test into the command to run.
func probeCommand(test []string) []string {
	if len(test) < 2 {
		return nil // no check, or NONE
	}
	switch test[0] {
	case "CMD":
		return test[1:]
	case "CMD-SHELL":
		return []string{"/bin/sh", "-c", test[1]}
	}
	return nil
}

func (c *Compose) Pause(ctx context.Context, services []string) error {
	return c.docker(ctx, ioSpec{}, c.composeArgs(append([]string{"stop"}, services...)...)...)
}

func (c *Compose) Resume(ctx context.Context, services []string) error {
	return c.docker(ctx, ioSpec{}, c.composeArgs(append([]string{"start"}, services...)...)...)
}

// running reports whether a service is part of the stack and up.
func (c *Compose) running(ctx context.Context, service string) (bool, error) {
	have, err := c.containers(ctx)
	return have[service].State == "running", err
}

// in runs a shell script inside a running service and returns what it printed.
func (c *Compose) in(ctx context.Context, service, script string) (string, error) {
	var out bytes.Buffer
	err := c.docker(ctx, ioSpec{stdin: strings.NewReader(script), stdout: &out},
		c.composeArgs("exec", "-T", service, "sh", "-s")...)
	return strings.TrimSpace(out.String()), err
}

func (c *Compose) query(ctx context.Context, sql string) (string, error) {
	user, db, err := c.env()
	if err != nil {
		return "", err
	}
	var out bytes.Buffer
	err = c.exec(ctx, ioSpec{stdout: &out}, "psql", "-U", user, "-d", db, "-qAtX", "-v", "ON_ERROR_STOP=1", "-c", sql)
	return strings.TrimSpace(out.String()), err
}

// Calls counts the call legs in FreeSWITCH and the people in meetings.
func (c *Compose) Calls(ctx context.Context) (int, error) {
	n, err := c.channels(ctx, "")
	if err != nil {
		return 0, err
	}
	up, err := c.running(ctx, svcMeet)
	if err != nil || !up {
		return n, err
	}
	// Rows of a meeting that nobody closed are not people: no meeting lasts 12 hours.
	out, err := c.query(ctx, "SELECT count(*) FROM meeting_attendance WHERE left_at IS NULL AND joined_at > now() - interval '12 hours'")
	if err != nil {
		return 0, fmt.Errorf("counting people in meetings: %w", err)
	}
	m, err := strconv.Atoi(out)
	return n + m, err
}

// channels runs a FreeSWITCH command, if any, and then counts the call legs.
func (c *Compose) channels(ctx context.Context, first string) (int, error) {
	have, err := c.containers(ctx)
	if err != nil || have[svcPBX].State != "running" {
		return 0, err
	}
	script := "fs_cli -x 'show channels count'\n"
	if first != "" {
		script = "fs_cli -x '" + first + "' >/dev/null && " + script
	}
	out, err := c.in(ctx, svcPBX, script)
	n := 0
	if err == nil {
		n, err = parseCount(out)
	}
	if err != nil && have[svcPBX].Health == "unhealthy" {
		return 0, nil // it does not even answer its own health check: no call runs through it
	}
	return n, err
}

// parseCount reads "12 total.".
func parseCount(out string) (int, error) {
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) == 2 && f[1] == "total." {
			return strconv.Atoi(f[0])
		}
	}
	return 0, fmt.Errorf("FreeSWITCH did not say how many calls are up: %q", out)
}

func (c *Compose) Freeze(ctx context.Context) (int, error) { return c.channels(ctx, "fsctl pause") }

func (c *Compose) Unfreeze(ctx context.Context) error {
	_, err := c.channels(ctx, "fsctl resume")
	return err
}

// emergencyEvery is how often the emergency numbers are handed to the edge again. They expire
// there after 5 minutes.
const emergencyEvery = 2 * time.Minute

func (c *Compose) Gate(ctx context.Context, mode string) error {
	up, err := c.running(ctx, svcEdge)
	if err != nil || !up {
		return err
	}
	script := kamcmd + " htable.sets zcgate mode " + mode
	switch mode {
	case rollout.GateOpen:
		// Deleting a key that is not there is an error, setting it first is not.
		script = kamcmd + " htable.sets zcgate mode open && " + kamcmd + " htable.delete zcgate mode"
	case rollout.GateRefuse:
		if time.Since(c.emergencyAt) >= emergencyEvery {
			if err := c.emergencyNumbers(ctx); err != nil {
				return fmt.Errorf("keeping emergency numbers open: %w", err)
			}
			c.emergencyAt = time.Now()
		}
	}
	return c.edge(ctx, script)
}

// edge runs Kamailio commands inside the SIP edge.
func (c *Compose) edge(ctx context.Context, script string) error {
	out, err := c.in(ctx, svcEdge, script+" 2>&1")
	if err != nil {
		return fmt.Errorf("%w: %s", err, out)
	}
	if strings.Contains(out, "No such htable") {
		return rollout.ErrNoGate
	}
	if i := strings.Index(out, "error:"); i >= 0 {
		line, _, _ := strings.Cut(out[i:], "\n")
		return fmt.Errorf("SIP edge: %s", line)
	}
	return nil
}

// emergencyNumbers tells the edge which numbers pass while new calls are refused.
func (c *Compose) emergencyNumbers(ctx context.Context) error {
	out, err := c.query(ctx, "SELECT DISTINCT n || '@' || t.sip_domain FROM tenants t, unnest(pbx_emergency_numbers(t.id)) n WHERE t.sip_domain IS NOT NULL")
	if err != nil {
		return err
	}
	var script strings.Builder
	for _, n := range strings.Fields(out) {
		if strings.Trim(strings.ToLower(n), "abcdefghijklmnopqrstuvwxyz0123456789.-+*#@") != "" {
			return fmt.Errorf("odd emergency number %q", n)
		}
		fmt.Fprintf(&script, "%s htable.sets zcemerg '%s' 1\n", kamcmd, n)
	}
	return c.edge(ctx, script.String())
}

var _ rollout.Stack = (*Compose)(nil)
