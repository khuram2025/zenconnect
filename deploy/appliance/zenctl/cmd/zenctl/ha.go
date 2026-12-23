package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/docker"
	"github.com/khuram2025/zenconnect/deploy/appliance/zenctl/internal/ha"
)

const haUsage = `usage: zenctl ha <command>
  init  --name a --address 10.0.0.11 --peer b=10.0.0.12 --witness w=10.0.0.13 --floating 10.0.0.10/24
        (--interface eth0 | --address-hook PROGRAM) [--stack DIR [--project P] [-f FILE ...]]
                      make this server the first of a pair; writes a join file for each other machine
  join  <file> [--interface eth0]   on the other server and on the witness
  agent | guard | witness           the services (see deploy/appliance/systemd)
  status [--json]
  missing                           name the files that only one server has, and cannot read
  switchover                        let the standby take over now, without losing anything
  takeover --force [--alone]        on the standby: go on with the copy that is here`

func cmdHA(ctx context.Context, root string, args []string) error {
	if len(args) == 0 {
		return errors.New(haUsage)
	}
	cmd, args := args[0], args[1:]
	switch cmd {
	case "init":
		return haInit(root, args)
	case "join":
		fs := flag.NewFlagSet("ha join", flag.ContinueOnError)
		iface := fs.String("interface", "", "network interface for the floating address (default: the same as on the first server)")
		file, err := oneArg(fs, args, "zenctl ha join <file> [--interface eth0]")
		if err != nil {
			return err
		}
		c, err := ha.Join(root, file, *iface)
		if err != nil {
			return err
		}
		fmt.Printf("this is %s now. Delete %s here and on the first server: it holds a private key.\n", c.Name, file)
		return nil
	}
	cfg, err := ha.LoadConfig(root)
	if err != nil {
		return err
	}
	logf := func(f string, a ...any) {
		fmt.Fprintf(os.Stderr, "%s ha: %s\n", time.Now().Format("2006-01-02 15:04:05"), fmt.Sprintf(f, a...))
	}
	switch cmd {
	case "witness":
		return ha.RunWitness(ctx, root, cfg)
	case "agent":
		sys, err := docker.NewPair(root, cfg)
		if err != nil {
			return err
		}
		n, err := ha.NewNode(root, cfg, sys, haStatusFile(root, cfg), os.Stderr)
		if err != nil {
			return err
		}
		return n.Run(ctx)
	case "guard":
		sys, err := docker.NewPair(root, cfg)
		if err != nil {
			return err
		}
		return ha.Guard(ctx, root, sys, logf)
	case "status":
		fs := flag.NewFlagSet("ha status", flag.ContinueOnError)
		asJSON := fs.Bool("json", false, "everything, as JSON")
		if err := fs.Parse(args); err != nil {
			return err
		}
		return haStatus(ctx, root, cfg, *asJSON)
	case "missing":
		return haMissing(ctx, root, cfg)
	case "switchover":
		return haSwitchover(ctx, root, cfg)
	case "takeover":
		fs := flag.NewFlagSet("ha takeover", flag.ContinueOnError)
		force := fs.Bool("force", false, "accept that changes the copy here does not have are lost")
		alone := fs.Bool("alone", false, "also without the witness and the other server; make sure that the other server is off")
		if err := fs.Parse(args); err != nil {
			return err
		}
		if !*force {
			return errors.New("a standby that is ready takes over by itself. To go on with an older copy, use --force: what it does not have is lost")
		}
		me, err := ha.Dial(root, cfg, cfg.Name)
		if err != nil {
			return err
		}
		if err := me.Takeover(ctx, *alone); err != nil {
			return err
		}
		return waitRole(ctx, me, cfg.Name, ha.RoleActive, 5*time.Minute)
	}
	return errors.New(haUsage)
}

// haStatusFile is read by the ops service, which has the directory mounted.
func haStatusFile(root string, cfg *ha.Config) string {
	if cfg.Stack != "" {
		// deploy/compose mounts ../backups/status when BACKUP_STATUS_DIR is not set
		return filepath.Join(filepath.Dir(cfg.Stack), "backups", "status", "ha.json")
	}
	return filepath.Join(root, "backups", "status", "ha.json")
}

type memberFlag struct{ m *ha.Member }

func (f memberFlag) String() string { return "" }
func (f memberFlag) Set(v string) error {
	n, a, ok := strings.Cut(v, "=")
	if !ok {
		return errors.New("want NAME=ADDRESS")
	}
	f.m.Name, f.m.Address = n, withPort(a)
	return nil
}

func withPort(a string) string {
	if a != "" && !strings.Contains(a, ":") {
		return a + ":" + ha.DefaultPort
	}
	return a
}

func haInit(root string, args []string) error {
	fs := flag.NewFlagSet("ha init", flag.ContinueOnError)
	var c ha.Config
	self, peer, wit := ha.Member{}, ha.Member{}, ha.Member{Witness: true}
	fs.StringVar(&self.Name, "name", "", "name of this server")
	addr := fs.String("address", "", "this server's own address")
	fs.Var(memberFlag{&peer}, "peer", "NAME=ADDRESS of the other server")
	fs.Var(memberFlag{&wit}, "witness", "NAME=ADDRESS of the witness")
	fs.StringVar(&c.Floating, "floating", "", "address phones, carriers and browsers use, with prefix length")
	fs.StringVar(&c.Interface, "interface", "", "network interface that carries the floating address")
	fs.StringVar(&c.AddressHook, "address-hook", "", "program that moves the floating address, called with up|down and the address")
	fs.StringVar(&c.Stack, "stack", "", "compose project directory (default: the installed appliance)")
	fs.StringVar(&c.Project, "project", "", "compose project name, with --stack")
	fs.IntVar(&c.TTLSeconds, "lease-seconds", 0, "how long the server at work may be silent (default 9)")
	var files listFlag
	fs.Var(&files, "f", "compose file in --stack (repeatable)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	self.Address = withPort(*addr)
	c.Name, c.Members, c.Files = self.Name, []ha.Member{self, peer, wit}, files
	if c.Stack != "" {
		dir, err := filepath.Abs(c.Stack)
		if err != nil {
			return err
		}
		c.Stack, c.Files = dir, composeFiles(dir, files)
		if c.Project == "" {
			c.Project = "zenconnect"
		}
	}
	join, err := ha.Init(root, c)
	if err != nil {
		return err
	}
	if err := ha.MarkFirst(root); err != nil {
		return err
	}
	fmt.Println("Move each file to its machine over a safe way (it holds a private key), run `zenctl ha join <file>` there, then delete it:")
	for _, f := range join {
		fmt.Println(" ", f)
	}
	return nil
}

func haStatus(ctx context.Context, root string, cfg *ha.Config, asJSON bool) error {
	out := io.Writer(os.Stdout)
	if asJSON {
		out = io.Discard
	}
	w := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	defer w.Flush()
	all := map[string]any{}
	for _, m := range cfg.Members {
		c, err := ha.Dial(root, cfg, m.Name)
		if err != nil {
			return err
		}
		cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		if m.Witness {
			v, err := c.Votes(cctx)
			cancel()
			if err != nil {
				fmt.Fprintf(w, "%s\twitness\tdoes not answer\n", m.Name)
				continue
			}
			all[m.Name] = v
			fmt.Fprintf(w, "%s\twitness\tsays that %s was at work last\n", m.Name, v.ActiveNode)
			continue
		}
		s, err := c.Status(cctx)
		cancel()
		if err != nil {
			fmt.Fprintf(w, "%s\t-\tdoes not answer\n", m.Name)
			continue
		}
		all[m.Name] = s
		detail := ""
		switch {
		case s.Role == ha.RoleActive && s.Last != nil:
			detail = fmt.Sprintf("since %s (%s, %.0f s without service)", s.Last.At.Local().Format("2006-01-02 15:04"), s.Last.Reason, s.Last.Seconds)
		case s.Ready:
			detail = "ready to take over"
		}
		if len(s.Problems) > 0 {
			detail = strings.Join(s.Problems, "; ")
		}
		if s.Missing > 0 {
			detail = strings.TrimPrefix(fmt.Sprintf("%s; %d files are on one server only: zenctl ha missing", detail, s.Missing), "; ")
		}
		fmt.Fprintf(w, "%s\t%s\t%s\n", m.Name, s.Role, detail)
	}
	if asJSON {
		b, _ := json.MarshalIndent(all, "", "  ")
		fmt.Println(string(b))
	}
	return nil
}

// haMissing names the files that are on one server only, because that one cannot read them.
func haMissing(ctx context.Context, root string, cfg *ha.Config) error {
	w := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	n := 0
	seen := map[string]bool{} // right after a change both servers name them
	var errs []error
	for _, m := range cfg.Members {
		if m.Witness {
			continue
		}
		c, err := ha.Dial(root, cfg, m.Name)
		if err != nil {
			return err
		}
		cctx, cancel := context.WithTimeout(ctx, 30*time.Second)
		files, err := c.Missing(cctx)
		cancel()
		if err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", m.Name, err))
			continue
		}
		for _, f := range files {
			if k := f.OnlyOn + "/" + f.Tree + "/" + f.Path; seen[k] {
				continue
			} else {
				seen[k] = true
			}
			if n++; n == 1 {
				fmt.Fprintln(w, "ONLY ON\tFILE\tBYTES\tSINCE\tWHY")
			}
			fmt.Fprintf(w, "%s\t%s/%s\t%d\t%s\t%s\n", f.OnlyOn, f.Tree, f.Path, f.Size, f.Since.Local().Format("2006-01-02 15:04"), f.Why)
		}
	}
	w.Flush()
	if n == 0 && len(errs) == 0 {
		fmt.Println("both servers have every file")
	}
	return errors.Join(errs...)
}

func haSwitchover(ctx context.Context, root string, cfg *ha.Config) error {
	for _, m := range cfg.Members {
		if m.Witness {
			continue
		}
		c, err := ha.Dial(root, cfg, m.Name)
		if err != nil {
			return err
		}
		s, err := c.Status(ctx)
		if err != nil || s.Role != ha.RoleActive {
			continue
		}
		if err := c.Switchover(ctx); err != nil {
			return err
		}
		other := s.Peer.Name
		o, err := ha.Dial(root, cfg, other)
		if err != nil {
			return err
		}
		if s.Peer.Missing > 0 {
			fmt.Printf("%d files that %s cannot read stay on it (zenctl ha missing)\n", s.Peer.Missing, m.Name)
		}
		fmt.Printf("%s hands over to %s\n", m.Name, other)
		return waitRole(ctx, o, other, ha.RoleActive, 3*time.Minute)
	}
	return errors.New("no server is at work")
}

func waitRole(ctx context.Context, p *ha.Peer, name, role string, limit time.Duration) error {
	for end := time.Now().Add(limit); time.Now().Before(end); {
		if s, err := p.Status(ctx); err == nil && s.Role == role {
			fmt.Printf("%s is %s", name, role)
			if s.Last != nil && role == ha.RoleActive {
				fmt.Printf(", %.0f s without service", s.Last.Seconds)
			}
			fmt.Println()
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
	return fmt.Errorf("%s did not become %s within %s: see `zenctl ha status`", name, role, limit)
}

// inPair keeps the ordinary commands from working against the agent of a pair.
func inPair(ctx context.Context, root, cmd string) (handled bool, err error) {
	switch cmd {
	case "update", "rollout", "restore", "backup", "start", "stop", "recover", "install":
	default:
		return false, nil
	}
	if !ha.Configured(root) {
		return false, nil
	}
	cfg, err := ha.LoadConfig(root)
	if err != nil {
		return true, err
	}
	role := ""
	if me, err := ha.Dial(root, cfg, cfg.Name); err == nil {
		cctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		if s, err := me.Status(cctx); err == nil {
			role = s.Role
			if cmd == "stop" && role == ha.RoleActive && s.Peer.Ready {
				// The machine shuts down: let the other one go on without losing anything.
				return true, haSwitchover(ctx, root, cfg)
			}
		}
	}
	if role == ha.RoleActive {
		return cmd == "start", nil
	}
	switch cmd {
	case "start", "stop":
		fmt.Println("this server is part of a pair: the agent decides what runs (zenctl ha status)")
		return true, nil
	case "backup":
		fmt.Println("this server is not at work: the other one makes the backups")
		return true, nil
	}
	return true, fmt.Errorf("this server is not at work (%s): run `zenctl %s` on the other one. The standby copies software, settings and data by itself", orDefault(role, "the agent does not answer"), cmd)
}
