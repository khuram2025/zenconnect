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
