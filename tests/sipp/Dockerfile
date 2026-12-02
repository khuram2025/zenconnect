# SIPp in a container: gives the flood test its own source IP (a docker bridge address),
# separate from the host, which the edge trusts.
FROM alpine:3.22
RUN apk add --no-cache sipp
COPY *.xml /scenarios/
WORKDIR /scenarios
ENTRYPOINT ["sipp"]
