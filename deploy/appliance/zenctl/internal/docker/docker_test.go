package docker

import (
	"strings"
	"testing"
)

func TestFilterRoles(t *testing.T) {
	in := `SET default_transaction_read_only = off;
CREATE ROLE zen_admin;
ALTER ROLE zen_admin WITH SUPERUSER INHERIT CREATEROLE CREATEDB LOGIN REPLICATION BYPASSRLS;
CREATE ROLE zen_app;
ALTER ROLE zen_app WITH NOSUPERUSER INHERIT NOCREATEROLE NOCREATEDB LOGIN NOREPLICATION NOBYPASSRLS;
CREATE ROLE "odd""name";`
	out := filterRoles(in, "zen_admin")
	if strings.Contains(out, "CREATE ROLE zen_admin") || strings.Contains(out, "ALTER ROLE zen_admin") {
		t.Errorf("superuser must be left alone:\n%s", out)
	}
	if !strings.Contains(out, "WHERE rolname = 'zen_app') THEN CREATE ROLE zen_app;") {
		t.Errorf("zen_app not guarded:\n%s", out)
	}
	if !strings.Contains(out, "ALTER ROLE zen_app WITH") {
		t.Errorf("zen_app attributes dropped:\n%s", out)
	}
	if !strings.Contains(out, `rolname = 'odd""name'`) {
		t.Errorf("quoted role name:\n%s", out)
	}
}

func TestParseCount(t *testing.T) {
	if n, err := parseCount("\n12 total.\n"); err != nil || n != 12 {
		t.Errorf("got %d, %v", n, err)
	}
	// An answer that says nothing about calls must never pass for "no calls".
	for _, s := range []string{"", "+OK", "-ERR no reply", "[ERROR] fs_cli.c:1679 Error Connecting"} {
		if _, err := parseCount(s); err == nil {
			t.Errorf("%q taken for a count", s)
		}
	}
}

func TestProbeCommand(t *testing.T) {
	for _, c := range []struct {
		in   []string
		want string
	}{
		{nil, ""},
		{[]string{"NONE"}, ""},
		{[]string{"CMD", "pg_isready", "-U", "x"}, "pg_isready -U x"},
		{[]string{"CMD-SHELL", "a | b"}, "/bin/sh -c a | b"},
	} {
		if got := strings.Join(probeCommand(c.in), " "); got != c.want {
			t.Errorf("%v: got %q, want %q", c.in, got, c.want)
		}
	}
}
