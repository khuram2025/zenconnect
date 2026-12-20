// zenctl installs, updates, rolls back, backs up and restores a ZenConnect appliance.
//
//	zenctl keygen  --out <path>                                    create a release signing key pair
//	zenctl bundle  --stage <dir> --version <v> --key <path> --out <file.zcb> [--min-from <v>] [--commit <sha>]
//	zenctl verify  <bundle.zcb>                                    check a bundle's signature and contents
//	zenctl install <bundle.zcb> [--set KEY=VALUE ...]              first install (offline)
//	zenctl update  <bundle.zcb> [--allow-downgrade]                update; rolls back automatically on failure
//	zenctl recover                                                 finish/undo an interrupted update (boot)
//	zenctl start | stop                                            start (after recover) or stop the stack
//	zenctl status                                                  installed version, phase, history
//	zenctl backup  --out <file.zcbackup> [--passphrase-file <f> | --no-encrypt]
//	zenctl backup  --scheduled [--policy <file>]                  encrypted backup to the policy's target, prune, status file
//	zenctl restore-test [--policy <file>] [--file <f.zcbackup>]   restore the newest backup into a scratch database and check it
//	zenctl restore <file.zcbackup> [--passphrase-file <f>] [--set KEY=VALUE ...]
//
// Global flags (before the command): --root (default /opt/zenconnect, env ZC_ROOT),
// --keys-dir (default <root>/keys), --bin-dir (default /usr/local/sbin).
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/appliance"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/bundle"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/docker"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/sign"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/keys"
)

var buildVersion = "dev"

type setFlag map[string]string

func (s setFlag) String() string { return "" }
func (s setFlag) Set(v string) error {
	k, val, ok := strings.Cut(v, "=")
	if !ok || k == "" || strings.ContainsAny(k, " \n=") || strings.Contains(val, "\n") {
		return fmt.Errorf("want KEY=VALUE, got %q", v)
	}
	s[k] = val
	return nil
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "zenctl: error:", err)
		if errors.Is(err, appliance.ErrRolledBack) {
			os.Exit(3)
		}
		os.Exit(1)
	}
}

func usage() error {
	return errors.New("usage: zenctl [--root DIR] [--keys-dir DIR] [--bin-dir DIR] <keygen|bundle|verify|install|update|recover|start|stop|status|backup|restore-test|restore|version> ...")
}

func run(args []string) error {
	g := flag.NewFlagSet("zenctl", flag.ContinueOnError)
	root := g.String("root", envOr("ZC_ROOT", "/opt/zenconnect"), "appliance root directory")
	keysDir := g.String("keys-dir", "", "extra trusted public keys (default <root>/keys)")
	binDir := g.String("bin-dir", envOr("ZC_BIN_DIR", "/usr/local/sbin"), "where to install the zenctl shipped in a bundle (empty: do not)")
	if err := g.Parse(args); err != nil {
		return err
	}
	if g.NArg() == 0 {
		return usage()
	}
	cmd, rest := g.Arg(0), g.Args()[1:]

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	switch cmd {
	case "version":
		fmt.Println(buildVersion)
		return nil
	case "keygen":
		return cmdKeygen(rest)
	case "bundle":
		return cmdBundle(rest)
	}

	kr, err := keys.Embedded()
	if err != nil {
		return err
	}
	if *keysDir == "" {
		*keysDir = filepath.Join(*root, "keys")
	}
	if err := kr.LoadDir(*keysDir); err != nil {
		return err
	}
	m := &appliance.Manager{Root: *root, Keys: kr, NewRuntime: docker.New(os.Stderr), Log: os.Stderr, BinDir: *binDir}

	switch cmd {
	case "verify":
		if len(rest) != 1 {
			return errors.New("usage: zenctl verify <bundle.zcb>")
		}
		if len(kr) == 0 {
			return fmt.Errorf("no trusted keys: add a *.pub to %s", *keysDir)
		}
		tmp, err := os.MkdirTemp("", "zenctl-verify-")
		if err != nil {
			return err
		}
		defer os.RemoveAll(tmp)
		man, keyID, err := bundle.Extract(rest[0], kr, filepath.Join(tmp, "x"))
		if err != nil {
			return fmt.Errorf("bundle rejected: %w", err)
		}
		fmt.Printf("OK %s %s, %d files, signed by key %s, built %s\n", man.Product, man.Version, len(man.Files), keyID, man.Created.Format(time.RFC3339))
		return nil
	case "install":
		fs := flag.NewFlagSet("install", flag.ContinueOnError)
		set := setFlag{}
		fs.Var(set, "set", "KEY=VALUE for .env (repeatable), e.g. SIP_IP=192.0.2.10")
		b, err := oneArg(fs, rest, "zenctl install <bundle.zcb> [--set KEY=VALUE ...]")
		if err != nil {
			return err
		}
		if len(kr) == 0 {
			return fmt.Errorf("no trusted keys: add a *.pub to %s", *keysDir)
		}
		return m.Install(ctx, b, set)
	case "update":
		fs := flag.NewFlagSet("update", flag.ContinueOnError)
		down := fs.Bool("allow-downgrade", false, "allow installing an older or equal version")
		b, err := oneArg(fs, rest, "zenctl update <bundle.zcb> [--allow-downgrade]")
		if err != nil {
			return err
		}
		return m.Update(ctx, b, appliance.UpdateOptions{AllowDowngrade: *down})
	case "recover":
		return m.Recover(ctx)
	case "start":
		return m.Start(ctx)
	case "stop":
		return m.Stop(ctx)
	case "status":
		st, err := m.LoadState()
		if err != nil {
			return err
		}
		out, _ := json.MarshalIndent(st, "", "  ")
		fmt.Println(string(out))
		return nil
	case "backup":
		fs := flag.NewFlagSet("backup", flag.ContinueOnError)
		out := fs.String("out", "", "backup file to write (*.zcbackup)")
		pf := fs.String("passphrase-file", "", "file holding the encryption passphrase (or env ZC_BACKUP_PASSPHRASE)")
		plain := fs.Bool("no-encrypt", false, "write an unencrypted backup (it contains secrets)")
		sched := fs.Bool("scheduled", false, "run the scheduled backup of the backup policy (timer)")
		policy := fs.String("policy", "", "backup policy file (default <root>/backup-policy.json)")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if *sched {
			if *out != "" || *pf != "" || *plain || fs.NArg() != 0 {
				return errors.New("usage: zenctl backup --scheduled [--policy <file>]")
			}
			p, err := appliance.LoadPolicy(orDefault(*policy, m.PolicyPath()))
			if err != nil {
				return err
			}
			rs, err := m.ScheduledBackup(ctx, p)
			if err != nil {
				return fmt.Errorf("scheduled backup failed (status %s): %w", rs.ID, err)
			}
			fmt.Printf("scheduled backup %s written to %s (%d bytes, sha256 %s)\n", rs.File, p.TargetDir, rs.SizeBytes, rs.SHA256)
			return nil
		}
		if *out == "" || fs.NArg() != 0 {
			return errors.New("usage: zenctl backup --out <file.zcbackup> [--passphrase-file <f> | --no-encrypt]")
		}
		pass, err := passphrase(*pf)
		if err != nil {
			return err
		}
		if pass == "" && !*plain {
			return errors.New("backups hold passwords and keys: give --passphrase-file (or ZC_BACKUP_PASSPHRASE), or --no-encrypt")
		}
		bm, err := m.Backup(ctx, *out, pass)
		if err != nil {
			return err
		}
		fmt.Printf("backup of %s written to %s (%d files, encrypted=%v)\n", bm.Version, *out, len(bm.Files), bm.Encrypted)
		return nil
	case "restore-test":
		fs := flag.NewFlagSet("restore-test", flag.ContinueOnError)
		policy := fs.String("policy", "", "backup policy file (default <root>/backup-policy.json)")
		file := fs.String("file", "", "backup to test (default: the newest scheduled backup)")
		if err := fs.Parse(rest); err != nil {
			return err
		}
		if fs.NArg() != 0 {
			return errors.New("usage: zenctl restore-test [--policy <file>] [--file <f.zcbackup>]")
		}
		p, err := appliance.LoadPolicy(orDefault(*policy, m.PolicyPath()))
		if err != nil {
			return err
		}
		rs, err := m.RestoreTest(ctx, p, *file)
		rep, _ := json.MarshalIndent(rs.Report, "", "  ")
		fmt.Println(string(rep))
		if err != nil {
			return fmt.Errorf("restore drill failed (status %s): %w", rs.ID, err)
		}
		fmt.Printf("restore drill passed: %s restored and checked in %s\n", rs.File, (time.Duration(rs.DurationMS) * time.Millisecond).Round(time.Second))
		return nil
	case "restore":
		fs := flag.NewFlagSet("restore", flag.ContinueOnError)
		pf := fs.String("passphrase-file", "", "file holding the passphrase (or env ZC_BACKUP_PASSPHRASE)")
		set := setFlag{}
		fs.Var(set, "set", "KEY=VALUE for .env after restore (repeatable), e.g. SIP_IP=192.0.2.20")
		b, err := oneArg(fs, rest, "zenctl restore <file.zcbackup> [--passphrase-file <f>] [--set KEY=VALUE ...]")
		if err != nil {
			return err
		}
		pass, err := passphrase(*pf)
		if err != nil {
			return err
		}
		return m.Restore(ctx, b, pass, set)
	}
	return usage()
}

// oneArg parses flags that may come before or after the single positional argument.
func oneArg(fs *flag.FlagSet, args []string, use string) (string, error) {
	var pos []string
	for len(args) > 0 {
		if err := fs.Parse(args); err != nil {
			return "", err
		}
		args = fs.Args()
		if len(args) > 0 {
			pos = append(pos, args[0])
			args = args[1:]
		}
	}
	if len(pos) != 1 {
		return "", errors.New("usage: " + use)
	}
	return pos[0], nil
}

func passphrase(file string) (string, error) {
	if file != "" {
		b, err := os.ReadFile(file)
		if err != nil {
			return "", err
		}
		return strings.TrimRight(string(b), "\r\n"), nil
	}
	return os.Getenv("ZC_BACKUP_PASSPHRASE"), nil
}

func orDefault(v, d string) string {
	if v == "" {
		return d
	}
	return v
}

func envOr(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func cmdKeygen(args []string) error {
	fs := flag.NewFlagSet("keygen", flag.ContinueOnError)
	out := fs.String("out", "", "private key path; the public key goes to <out>.pub")
	comment := fs.String("comment", "", "label stored in the public key")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *out == "" {
		return errors.New("usage: zenctl keygen --out <path> [--comment <text>]")
	}
	if *comment == "" {
		*comment = filepath.Base(*out)
	}
	p, err := sign.Generate(*out, *comment)
	if err != nil {
		return err
	}
	fmt.Printf("private key %s (keep secret, never commit)\npublic key  %s.pub (key id %s)\n", *out, *out, p.ID())
	return nil
}

func cmdBundle(args []string) error {
	fs := flag.NewFlagSet("bundle", flag.ContinueOnError)
	stage := fs.String("stage", "", "staging directory (stack/, images/, bin/)")
	ver := fs.String("version", "", "release version, MAJOR.MINOR.PATCH[-pre]")
	key := fs.String("key", envOr("ZC_SIGNING_KEY", ""), "private signing key (or env ZC_SIGNING_KEY)")
	out := fs.String("out", "", "bundle file to write")
	minFrom := fs.String("min-from", "", "oldest installed version this bundle may update")
	commit := fs.String("commit", "", "git commit the bundle was built from")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *stage == "" || *ver == "" || *key == "" || *out == "" {
		return errors.New("usage: zenctl bundle --stage <dir> --version <v> --key <path> --out <file.zcb>")
	}
	if _, err := appliance.LoadConfig(filepath.Join(*stage, "stack")); err != nil {
		return fmt.Errorf("stage: %w", err)
	}
	priv, err := sign.LoadPrivate(*key)
	if err != nil {
		return err
	}
	m, err := bundle.Create(*stage, bundle.Meta{Product: appliance.Product, Version: *ver, MinFromVersion: *minFrom, GitCommit: *commit}, priv, *out)
	if err != nil {
		return err
	}
	fmt.Printf("bundle %s: %s %s, %d files, key %s\n", *out, m.Product, m.Version, len(m.Files), sign.KeyID(priv.Public().(ed25519.PublicKey)))
	return nil
}
