"""cdr-recovery: loads the call records PostgreSQL refused when FreeSWITCH wrote them. See README.md.

mod_cdr_pg_csv appends every INSERT that failed to cdr-spool.sql and never looks at it again. This worker reads that
file and gives each row to cdr_recover() (migration 152), which writes it unless the call already has its row.

The file may be open in FreeSWITCH at any time, and FreeSWITCH cannot be asked to let go of it safely (its handler for
the log rotation signal closes the database connection without a lock). So the file is never renamed, truncated or
deleted while it has its own name: what has been dealt with is turned into a hole (zero bytes, no disk space), and the
hole is also how the next round knows where to go on. Other files in the folder (cdr-spool.sql.<anything>: rotated by
FreeSWITCH, or brought back by hand) are deleted once nothing is left in them.

What happens to a row:
  loaded / present   gone from the file (already in cdrs: nothing is written)
  no company         gone from the file: cdrs cannot hold it and nobody could see it; only counted in the log
  refused again      moved to rejected/, tried again once a day, deleted after CDR_REJECT_KEEP_DAYS
  database trouble   stays; the round ends and the next one starts at the same row

The log has counts, causes and error codes, never numbers or names.
Environment: PG* (role zen_cdr), CDR_SPOOL_DIR, CDR_RECOVERY_INTERVAL_S, CDR_REJECT_KEEP_DAYS, HEALTH_PORT."""
import collections
import ctypes
import errno
import json
import logging
import os
import re
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ENV = os.environ.get
SPOOL = ENV("CDR_SPOOL_DIR", "/spool")
ACTIVE = "cdr-spool.sql"          # the name FreeSWITCH writes to
INTERVAL_S = float(ENV("CDR_RECOVERY_INTERVAL_S", "30"))
KEEP_S = float(ENV("CDR_REJECT_KEEP_DAYS", "7")) * 86400
RETRY_S = 86400
CHUNK = 1 << 20                   # also the longest row accepted
log = logging.getLogger("cdr-recovery")

STATEMENT = re.compile(r"INSERT INTO cdrs \(([a-z0-9_]+(?:,[a-z0-9_]+)*)\) VALUES \((.*)\);", re.DOTALL)
VALUE = re.compile(r"'((?:[^']|'')*)'|(null)|([-+0-9.eE]+)")

_libc = ctypes.CDLL(None, use_errno=True)
_KEEP_SIZE_PUNCH_HOLE = 0x01 | 0x02


class Trouble(Exception):
    """The database cannot take rows now."""


def parse(line):
    """One spooled statement -> {column: text or None}; None when it is not one. The statement itself is never run:
    it holds what callers sent."""
    m = STATEMENT.fullmatch(line.strip())
    if not m:
        return None
    cols, vals, pos, text = m[1].split(","), [], 0, m[2]
    while True:
        v = VALUE.match(text, pos)
        if not v:
            return None
        vals.append(None if v[2] else v[3] if v[3] is not None else v[1].replace("''", "'"))
        pos = v.end()
        if pos == len(text):
            break
        if text[pos] != ",":
            return None
        pos += 1
    return dict(zip(cols, vals)) if len(cols) == len(vals) == len(set(cols)) else None


def punch(fd, start, end):
    """Zero [start, end), all before it being zero already, and give the disk space back. Rows FreeSWITCH appends meanwhile are not touched."""
    if end <= start:
        return
    # from 0: a block is only given back when all of it is in one hole, and most rounds clear less than a block
    fallocate = getattr(_libc, "fallocate", None)
    if fallocate is None or fallocate(fd, _KEEP_SIZE_PUNCH_HOLE, ctypes.c_long(0), ctypes.c_long(end)) != 0:
        for at in range(start, end, CHUNK):   # a file system without holes: the space stays, the numbers do not
            os.pwrite(fd, b"\0" * min(CHUNK, end - at), at)


class Database:
    def __init__(self):
        self.conn = None

    def recover(self, row):
        """'loaded', 'present' or the SQLSTATE of a refusal that is the row's own fault. Raises Trouble otherwise."""
        import psycopg
        try:
            if self.conn is None or self.conn.closed:
                self.conn = psycopg.connect(
                    f"host={ENV('PGHOST', '127.0.0.1')} port={ENV('PGPORT', '5432')} dbname={ENV('PGDATABASE', 'zenconnect')} "
                    f"user={ENV('PGUSER', 'zen_cdr')} connect_timeout=5", password=ENV("PGPASSWORD", ""), autocommit=True)
            return self.conn.execute("SELECT cdr_recover(%s::jsonb)", (json.dumps(row),)).fetchone()[0]
        except psycopg.Error as e:
            state = e.sqlstate or ""
            # 22 bad value, 23 constraint (such as a company that is gone), P0 raised by a trigger, XX internal
            if state[:2] in ("22", "23", "P0", "XX") and not self.conn.closed:
                return state
            self.close()
            raise Trouble(state or type(e).__name__) from None

    def close(self):
        if self.conn is not None:
            self.conn.close()
            self.conn = None


class Recovery:
    def __init__(self, folder=SPOOL, db=None, clock=time.time):
        self.folder, self.db, self.clock = folder, db or Database(), clock
        self.rejected = os.path.join(folder, "rejected")
        self.sizes = {}          # file -> its size a round ago
        self.next_retry = 0.0
        self.state = {"waiting_bytes": 0, "rejected": 0, "trouble": None, "last_round": 0.0}
        self.count = collections.Counter()

    # -- one row
    def handle(self, raw):
        """Deals with one line; raises Trouble when it has to stay."""
        # bytes that are not UTF-8 may be the very reason it was refused: keep the call, mark the characters
        row = parse(raw.decode("utf-8", "replace"))
        if row is None:
            self.reject(raw, "unreadable")
        elif not row.get("tenant_id"):
            self.count[f"no company ({row.get('hangup_cause') or 'no cause'})"] += 1
        else:
            result = self.db.recover(row)
            if result in ("loaded", "present"):
                self.count[result] += 1
            else:
                self.reject(raw, result)

    def reject(self, raw, why):
        os.makedirs(self.rejected, mode=0o700, exist_ok=True)
        fd = os.open(os.path.join(self.rejected, ACTIVE), os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(b"%d\t%s\n" % (int(self.clock()), raw.strip(b"\n")))
            f.flush()
            os.fsync(f.fileno())
        self.count[f"refused again ({why})"] += 1

    # -- one file
    def read(self, name):
        path = os.path.join(self.folder, name)
        fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
        try:
            size, before = os.fstat(fd).st_size, self.sizes.get(name)
            # Only what was there a round ago: the INSERT behind the newest rows may still be finishing.
            end = min(size, before or 0)
            at = done = self.start(fd, end)
            settled = name != ACTIVE and before == size   # nobody writes to it any more: its last line is whole
            try:
                while at < end:
                    chunk = os.pread(fd, min(CHUNK, end - at), at)
                    cut = chunk.rfind(b"\n") + 1
                    if not cut:
                        if len(chunk) < CHUNK and not settled:
                            break                 # the line is still being written
                        cut = len(chunk)
                    for line in chunk[:cut].split(b"\n"):
                        if line.strip():
                            self.handle(line)
                        at = min(at + len(line) + 1, done + cut)
                    punch(fd, done, at)
                    done = at
                    self.state["last_round"] = self.clock()   # a long backlog is not a hang
            finally:
                punch(fd, done, at)               # also when the database stopped answering in the middle
            self.sizes[name] = size
            left = size - at
            if settled and not left:
                os.unlink(path)
                self.sizes.pop(name, None)
            return left
        finally:
            os.close(fd)

    @staticmethod
    def start(fd, end):
        """Where the first byte is that is not part of the hole."""
        try:
            at = os.lseek(fd, 0, os.SEEK_DATA)
        except OSError as e:
            if e.errno == errno.ENXIO:            # nothing but a hole, or an empty file
                return end
            at = 0                                # a file system that cannot tell: skip the zeros by reading
        while at < end:
            chunk = os.pread(fd, min(CHUNK, end - at), at)
            rest = chunk.lstrip(b"\0")
            if rest:
                return at + len(chunk) - len(rest)
            at += len(chunk)
        return end

    # -- rows refused before
    def retry(self):
        path = os.path.join(self.rejected, ACTIVE)
        if not os.path.exists(path):
            return
        kept, now = 0, self.clock()
        with open(path, "rb") as f, open(os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as new:
            for line in f:
                since, _, raw = line.partition(b"\t")
                row = parse(raw.decode("utf-8", "replace"))
                result = self.db.recover(row) if row else None
                if result in ("loaded", "present"):
                    self.count[result] += 1
                elif not since.isdigit() or now - int(since) > KEEP_S:
                    self.count["given up"] += 1
                else:
                    new.write(line)
                    kept += 1
            new.flush()
            os.fsync(new.fileno())
        os.rename(path + ".new", path)
        if not kept:
            os.unlink(path)

    # -- all of it
    def round(self):
        self.count.clear()
        waiting, trouble = 0, None
        names = sorted(n for n in os.listdir(self.folder) if n.startswith(ACTIVE) and os.path.isfile(os.path.join(self.folder, n)))
        for gone in set(self.sizes) - set(names):
            del self.sizes[gone]
        for name in names:
            try:
                waiting += self.read(name)
            except Trouble as e:
                trouble = str(e)
                self.sizes[name] = os.path.getsize(os.path.join(self.folder, name))
                waiting += self.left(name)
            except OSError as e:                  # one file that cannot be read does not stop the others
                log.error("%s: %s", name, e.strerror)
        try:
            if not trouble and self.clock() >= self.next_retry:
                self.retry()
                self.next_retry = self.clock() + RETRY_S
        except Trouble as e:
            trouble = str(e)
        if self.count:
            log.info("call records: %s", ", ".join(f"{k} {n}" for k, n in sorted(self.count.items())))
        if trouble and trouble != self.state["trouble"]:
            log.warning("the database does not take call records now (%s); %d bytes wait", trouble, waiting)
        elif self.state["trouble"] and not trouble:
            log.info("the database takes call records again")
        if not trouble and not waiting:
            self.db.close()                       # nothing to do: hold no connection
        self.state = {"waiting_bytes": waiting, "rejected": self.rejects(), "trouble": trouble, "last_round": self.clock()}

    def left(self, name):
        fd = os.open(os.path.join(self.folder, name), os.O_RDONLY)
        try:
            size = os.fstat(fd).st_size
            return size - self.start(fd, size)
        finally:
            os.close(fd)

    def rejects(self):
        try:
            with open(os.path.join(self.rejected, ACTIVE), "rb") as f:
                return sum(1 for _ in f)
        except OSError:
            return 0


def become_owner(folder):
    """The files are readable only for FreeSWITCH's user. Its number is the image's business, so take it from the
    folder, which FreeSWITCH's start gives to that user."""
    while True:
        s = os.stat(folder)
        if s.st_uid:
            break
        log.info("waiting for FreeSWITCH to take over its folder")
        time.sleep(2)
    if os.getuid() == 0:
        os.setgroups([])
        os.setgid(s.st_gid)
        os.setuid(s.st_uid)


def serve_health(recovery, port):
    class Health(BaseHTTPRequestHandler):
        def do_GET(self):
            alive = time.time() - recovery.state["last_round"] < 10 * INTERVAL_S + 300
            ok = alive if self.path == "/healthz" else alive and not recovery.state["trouble"]
            body = json.dumps({"status": "ok" if ok else "unavailable", **recovery.state}).encode()
            self.send_response(200 if ok else 503)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass
    threading.Thread(target=ThreadingHTTPServer(("127.0.0.1", port), Health).serve_forever, daemon=True).start()


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s", stream=sys.stdout)
    os.umask(0o077)
    become_owner(SPOOL)
    recovery = Recovery()
    recovery.state["last_round"] = time.time()
    serve_health(recovery, int(ENV("HEALTH_PORT", "8111")))
    log.info("reading %s every %g s; rejected rows are kept %g days", SPOOL, INTERVAL_S, KEEP_S / 86400)
    while True:
        try:
            recovery.round()
        except Exception as e:  # noqa: BLE001 - the next round starts again; never print a row
            log.error("round failed: %s", type(e).__name__)
        time.sleep(INTERVAL_S)


if __name__ == "__main__":
    main()
