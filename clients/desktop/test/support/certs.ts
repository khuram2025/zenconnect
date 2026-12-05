/** Test certificates made with openssl at run time (no keys are committed). */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ossl = (dir: string, args: string[]) => execFileSync("openssl", args, { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });

export interface TestPki {
  caPem: string;
  leafPem: string;
  interPem?: string;
  dir: string;
}

let cached: TestPki | null = null;

/** CA -> leaf for 127.0.0.1 / localhost / zen.acme.local, like deploy/compose/certs.sh. */
export function testCa(opts: { days?: number; withIntermediate?: boolean; fresh?: boolean } = {}): TestPki {
  if (cached && !opts.fresh && !opts.withIntermediate && !opts.days) return cached;
  const dir = mkdtempSync(join(tmpdir(), "zc-pki-"));
  ossl(dir, ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "30", "-subj", "/CN=ZenConnect Test CA/O=ZenConnect",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign", "-keyout", "ca.key", "-out", "ca.crt"]);
  let signer = ["-CA", "ca.crt", "-CAkey", "ca.key"];
  let interPem: string | undefined;
  if (opts.withIntermediate) {
    ossl(dir, ["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=ZenConnect Test Intermediate", "-keyout", "int.key", "-out", "int.csr"]);
    writeFileSync(join(dir, "int.ext"), "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n");
    ossl(dir, ["x509", "-req", "-in", "int.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "30", "-extfile", "int.ext", "-out", "int.crt"]);
    interPem = readFileSync(join(dir, "int.crt"), "utf8");
    signer = ["-CA", "int.crt", "-CAkey", "int.key"];
  }
  ossl(dir, ["req", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-subj", "/CN=127.0.0.1/O=ZenConnect", "-keyout", "server.key", "-out", "server.csr"]);
  writeFileSync(join(dir, "server.ext"), "subjectAltName=IP:127.0.0.1,DNS:localhost,DNS:zen.acme.local\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n");
  ossl(dir, ["x509", "-req", "-in", "server.csr", ...signer, "-CAcreateserial", "-days", String(opts.days ?? 20), "-extfile", "server.ext", "-out", "server.pem"]);
  const pki = { caPem: readFileSync(join(dir, "ca.crt"), "utf8"), leafPem: readFileSync(join(dir, "server.pem"), "utf8"), interPem, dir };
  if (!opts.fresh && !opts.withIntermediate && !opts.days) cached = pki;
  return pki;
}
