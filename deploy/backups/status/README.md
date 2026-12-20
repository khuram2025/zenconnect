Development stand-in for /opt/zenconnect/backups/status on an appliance: `zenctl backup --scheduled`
and `zenctl restore-test` write their run files to `runs/` here, and the ops service reads them
(compose mounts this directory read-only; OPS_BACKUP_STATUS_HOST_DIR overrides it).
