package docker

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/appliance"
)

// The restore drill's scratch database: the stack's own PostgreSQL image in a container with no
// network and an anonymous data volume, removed (with the volume) when the drill ends. It never
// touches the running stack.

const scratchDB = "zc_drill"

type scratch struct {
	c    *Compose
	name string
	user string
}

func randHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// ScratchDatabase starts the scratch PostgreSQL and waits until it takes connections.
func (c *Compose) ScratchDatabase(ctx context.Context, superuser string) (appliance.ScratchDB, error) {
	m, err := c.model(ctx)
	if err != nil {
		return nil, err
	}
	img := m.Services[c.Cfg.Database.Service].Image
	if img == "" {
		return nil, fmt.Errorf("service %s has no image", c.Cfg.Database.Service)
	}
	s := &scratch{c: c, name: "zc-restore-drill-" + randHex(4), user: superuser}
	if err := c.docker(ctx, ioSpec{stdout: io.Discard}, "run", "-d", "--rm", "--name", s.name, "--network", "none",
		"--label", "zenconnect.restore-drill=1",
		"--mount", "type=volume,dst=/var/lib/postgresql/data",
		"-e", "PGDATA=/var/lib/postgresql/data/pgdata",
		"-e", "POSTGRES_USER="+superuser, "-e", "POSTGRES_DB=postgres",
		// No network at all, so local trust is the only way in; a random password anyway.
		"-e", "POSTGRES_PASSWORD="+randHex(16), "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
		img); err != nil {
		return nil, err
	}
	// The image's entrypoint runs a temporary server while it initialises; wait for the real one.
	deadline := time.Now().Add(2 * time.Minute)
	for {
		var logs bytes.Buffer
		_ = c.run(ctx, "/", ioSpec{stdout: &logs}, "sh", "-c", "docker logs "+s.name+" 2>&1")
		if strings.Contains(logs.String(), "PostgreSQL init process complete") &&
			c.docker(ctx, ioSpec{stdout: io.Discard}, "exec", s.name, "pg_isready", "-q", "-U", superuser, "-d", "postgres") == nil {
			break
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			s.Close(context.WithoutCancel(ctx))
			return nil, errors.New("scratch database did not start within 2 minutes")
		}
		time.Sleep(time.Second)
	}
	qi := func(x string) string { return `"` + strings.ReplaceAll(x, `"`, `""`) + `"` }
	if err := s.psql(ctx, nil, io.Discard, "postgres", "-c", "CREATE DATABASE "+scratchDB+" OWNER "+qi(superuser)+" TEMPLATE template0"); err != nil {
		s.Close(context.WithoutCancel(ctx))
		return nil, err
	}
	return s, nil
}

func (s *scratch) psql(ctx context.Context, in io.Reader, out io.Writer, db string, args ...string) error {
	a := append([]string{"exec", "-i", s.name, "psql", "-U", s.user, "-d", db, "-v", "ON_ERROR_STOP=1", "-qAtX"}, args...)
	return s.c.docker(ctx, ioSpec{stdin: in, stdout: out}, a...)
}

// Restore loads the roles (guarded, as a restore does) and the database dump.
func (s *scratch) Restore(ctx context.Context, roles, dump io.Reader) error {
	var sql bytes.Buffer
	if _, err := io.Copy(&sql, roles); err != nil {
		return err
	}
	if err := s.c.docker(ctx, ioSpec{stdin: strings.NewReader(filterRoles(sql.String(), s.user)), stdout: io.Discard},
		"exec", "-i", s.name, "psql", "-U", s.user, "-d", "postgres", "-q"); err != nil {
		return err
	}
	return s.c.docker(ctx, ioSpec{stdin: dump, stdout: io.Discard}, "exec", "-i", s.name,
		"pg_restore", "-U", s.user, "-d", scratchDB, "--exit-on-error", "--no-comments")
}

// Query runs one statement and returns its unaligned output.
func (s *scratch) Query(ctx context.Context, q string) (string, error) {
	var out bytes.Buffer
	err := s.psql(ctx, nil, &out, scratchDB, "-c", q)
	return out.String(), err
}

// Close removes the container and its data volume.
func (s *scratch) Close(ctx context.Context) error {
	return s.c.docker(ctx, ioSpec{stdout: io.Discard}, "rm", "-f", "-v", s.name)
}
