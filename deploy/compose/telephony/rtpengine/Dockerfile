# ZenConnect RTPEngine (media relay) - userspace forwarding, Alpine's official package.
FROM alpine:3.22
RUN apk add --no-cache rtpengine tini
COPY entrypoint.sh /usr/local/bin/zen-rtpengine-entrypoint
RUN chmod 755 /usr/local/bin/zen-rtpengine-entrypoint
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/zen-rtpengine-entrypoint"]
