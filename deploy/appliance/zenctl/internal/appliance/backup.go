package appliance

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"filippo.io/age"
)

// Backup archive (*.zcbackup): a gzip tar, optionally encrypted with age (passphrase), holding
//
//	backup.json          what was backed up and the SHA-256 of every other file
//	config/<path>        the persistent files and directories (.env, secrets/, certs/, ...)
//	db/roles.sql         pg_dumpall --roles-only --no-role-passwords
//	db/database.dump     pg_dump -Fc of the application database
//	volumes/<name>.tar   each data volume (voicemail, recordings, TLS certificates, ...)
const (
	BackupFormat   = "zenconnect-backup/v1"
	backupManifest = "backup.json"
	ageMagic       = "age-encryption.org/v1"
)

type BackupFile struct {
	Path   string `json:"path"`
	SHA256 string `json:"sha256"`
	Size   int64  `json:"size"`
}

type BackupManifest struct {
	Format    string       `json:"format"`
	Project   string       `json:"project"`
	Version   string       `json:"version"`
	Created   time.Time    `json:"created"`
	Hostname  string       `json:"hostname"`
	Encrypted bool         `json:"encrypted"`
	Files     []BackupFile `json:"files"`
}

// writeBackup dumps the running stack into a staging dir, then packs it to out.
func (m *Manager) writeBackup(ctx context.Context, rt Runtime, cfg *Config, ver, out, passphrase string) (*BackupManifest, error) {
	stage, err := os.MkdirTemp(filepath.Dir(out), ".backup-stage-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(stage)

	for _, p := range cfg.PersistentFiles {
		src := filepath.Join(m.stackDir(), p)
		if _, err := os.Stat(src); os.IsNotExist(err) {
			continue
		}
		if err := copySiteData(src, filepath.Join(stage, "config", p)); err != nil {
			return nil, err
		}
	}

	if err := os.MkdirAll(filepath.Join(stage, "db"), 0o700); err != nil {
		return nil, err
	}
	roles, err := os.OpenFile(filepath.Join(stage, "db", "roles.sql"), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, err
	}
	dump, err := os.OpenFile(filepath.Join(stage, "db", "database.dump"), os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		roles.Close()
		return nil, err
	}
	m.logf("backup: dumping database")
	err = rt.DumpDatabase(ctx, roles, dump)
	roles.Close()
	dump.Close()
	if err != nil {
		return nil, fmt.Errorf("database dump: %w", err)
	}

	if err := os.MkdirAll(filepath.Join(stage, "volumes"), 0o700); err != nil {
		return nil, err
	}
	for _, v := range cfg.Volumes {
		m.logf("backup: volume %s", v)
		f, err := os.OpenFile(filepath.Join(stage, "volumes", v+".tar"), os.O_CREATE|os.O_WRONLY, 0o600)
		if err != nil {
			return nil, err
		}
		err = rt.ExportVolume(ctx, v, f)
		f.Close()
		if err != nil {
			return nil, fmt.Errorf("volume %s: %w", v, err)
		}
	}

	host, _ := os.Hostname()
	bm := &BackupManifest{Format: BackupFormat, Project: cfg.Project, Version: ver, Created: m.now(), Hostname: host, Encrypted: passphrase != ""}
	err = filepath.WalkDir(stage, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, _ := filepath.Rel(stage, p)
		sum, n, err := sha256File(p)
		bm.Files = append(bm.Files, BackupFile{Path: filepath.ToSlash(rel), SHA256: sum, Size: n})
		return err
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(bm.Files, func(i, j int) bool { return bm.Files[i].Path < bm.Files[j].Path })
	return bm, packBackup(stage, bm, out, passphrase)
}

func packBackup(stage string, bm *BackupManifest, out, passphrase string) (err error) {
	tmp := out + ".partial"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			f.Close()
			os.Remove(tmp)
		}
	}()
	var w io.Writer = f
	var enc io.WriteCloser
	if passphrase != "" {
		r, err := age.NewScryptRecipient(passphrase)
		if err != nil {
			return err
		}
		if enc, err = age.Encrypt(f, r); err != nil {
			return err
		}
		w = enc
	}
	gz := gzip.NewWriter(w)
	tw := tar.NewWriter(gz)
	mj, _ := json.MarshalIndent(bm, "", "  ")
	if err := tw.WriteHeader(&tar.Header{Name: backupManifest, Mode: 0o600, Size: int64(len(mj)), ModTime: bm.Created, Typeflag: tar.TypeReg}); err != nil {
		return err
	}
	if _, err := tw.Write(mj); err != nil {
		return err
	}
	for _, file := range bm.Files {
		src, err := os.Open(filepath.Join(stage, filepath.FromSlash(file.Path)))
		if err != nil {
			return err
		}
		err = tw.WriteHeader(&tar.Header{Name: file.Path, Mode: 0o600, Size: file.Size, ModTime: bm.Created, Typeflag: tar.TypeReg, Format: tar.FormatPAX})
		if err == nil {
			_, err = io.Copy(tw, src)
		}
		src.Close()
		if err != nil {
			return err
		}
	}
	if err := tw.Close(); err != nil {
		return err
	}
	if err := gz.Close(); err != nil {
		return err
	}
	if enc != nil {
		if err := enc.Close(); err != nil {
			return err
		}
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	return os.Rename(tmp, out)
}

// extractBackup unpacks and checks a backup into a new temporary directory under tmpParent.
func extractBackup(src, passphrase, tmpParent string) (dir string, bm *BackupManifest, err error) {
	f, err := os.Open(src)
	if err != nil {
		return "", nil, err
	}
	defer f.Close()
	br := bufio.NewReader(f)
	var r io.Reader = br
	head, _ := br.Peek(len(ageMagic))
	if bytes.Equal(head, []byte(ageMagic)) {
		if passphrase == "" {
			return "", nil, errors.New("backup is encrypted: give the passphrase (--passphrase-file or ZC_BACKUP_PASSPHRASE)")
		}
		id, err := age.NewScryptIdentity(passphrase)
		if err != nil {
			return "", nil, err
		}
		if r, err = age.Decrypt(br, id); err != nil {
			return "", nil, fmt.Errorf("cannot decrypt backup (wrong passphrase?): %w", err)
		}
	}
	gz, err := gzip.NewReader(r)
	if err != nil {
		return "", nil, fmt.Errorf("backup is not a valid archive: %w", err)
	}
	tr := tar.NewReader(gz)
	if err := os.MkdirAll(tmpParent, 0o700); err != nil {
		return "", nil, err
	}
	dir, err = os.MkdirTemp(tmpParent, ".restore-")
	if err != nil {
		return "", nil, err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(dir)
		}
	}()
	bm = &BackupManifest{}
	gotManifest := false
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", nil, fmt.Errorf("backup archive is damaged: %w", err)
		}
		if h.Typeflag != tar.TypeReg || !safeRel(h.Name) {
			return "", nil, fmt.Errorf("backup contains unexpected entry %q", h.Name)
		}
		if h.Name == backupManifest {
			b, err := io.ReadAll(io.LimitReader(tr, 4<<20))
			if err != nil {
				return "", nil, err
			}
			if err := json.Unmarshal(b, bm); err != nil {
				return "", nil, fmt.Errorf("backup.json: %w", err)
			}
			gotManifest = true
			continue
		}
		dst := filepath.Join(dir, filepath.FromSlash(h.Name))
		if err := os.MkdirAll(filepath.Dir(dst), 0o700); err != nil {
			return "", nil, err
		}
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
		if err != nil {
			return "", nil, err
		}
		_, err = io.Copy(out, tr)
		out.Close()
		if err != nil {
			return "", nil, fmt.Errorf("backup archive is damaged: %w", err)
		}
	}
	if !gotManifest || bm.Format != BackupFormat {
		return "", nil, errors.New("not a ZenConnect backup (backup.json missing or wrong format)")
	}
	for _, file := range bm.Files {
		if !safeRel(file.Path) {
			return "", nil, fmt.Errorf("backup.json: unsafe path %q", file.Path)
		}
		sum, n, err := sha256File(filepath.Join(dir, filepath.FromSlash(file.Path)))
		if err != nil {
			return "", nil, fmt.Errorf("backup is missing %s", file.Path)
		}
		if sum != file.SHA256 || n != file.Size {
			return "", nil, fmt.Errorf("backup file %s is corrupted (checksum mismatch)", file.Path)
		}
	}
	return dir, bm, nil
}

func safeRel(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || path.Clean(p) != p || strings.Contains(p, "\\") {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == ".." || part == "." {
			return false
		}
	}
	return true
}

// IsEncryptedBackup reports whether the file starts with an age header.
func IsEncryptedBackup(p string) bool {
	f, err := os.Open(p)
	if err != nil {
		return false
	}
	defer f.Close()
	head := make([]byte, len(ageMagic))
	n, _ := io.ReadFull(f, head)
	return string(head[:n]) == ageMagic
}
