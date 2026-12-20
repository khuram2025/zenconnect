# ZenConnect Kamailio SIP edge - dev image built from Ubuntu's official packages.
# (Alpine's musl build of the tls module segfaults at start-up, so this image uses glibc.)
FROM ubuntu:26.04

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      kamailio kamailio-tls-modules kamailio-extra-modules kamailio-postgres-modules \
      kamailio-websocket-modules openssl tini ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && for m in htable pike path tls sanity tmx nathelper db_postgres auth auth_db rtpengine sdpops \
             sipdump xhttp websocket topoh textopsx; do \
      test -f /usr/lib/x86_64-linux-gnu/kamailio/modules/$m.so || { echo "missing module $m"; exit 1; }; \
    done

COPY kamailio.cfg.tpl /etc/kamailio/kamailio.cfg.tpl
COPY tls.cfg /etc/kamailio/tls.cfg
COPY entrypoint.sh /usr/local/bin/zen-kamailio-entrypoint
RUN chmod 755 /usr/local/bin/zen-kamailio-entrypoint

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/zen-kamailio-entrypoint"]
