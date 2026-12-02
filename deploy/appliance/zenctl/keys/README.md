# Trusted release keys

Every `*.pub` file here is compiled into `zenctl` and trusted to sign release bundles.
Appliances also trust `*.pub` files in `/opt/zenconnect/keys/` (or `--keys-dir`).

Only public keys belong here. Create the release key pair offline, keep the private key off
this repository (a hardware token or an offline machine, plus an encrypted backup), and
commit only the `.pub` file:

```sh
zenctl keygen --out zenconnect-release-2026   # writes zenconnect-release-2026 (private) and .pub
```
