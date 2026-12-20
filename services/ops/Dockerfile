# Build: docker build -t zenconnect/ops services/ops
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ops ./cmd/ops && mkdir -p /out/logs

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ops /ops
# The central log store (a named volume mounted here takes this owner on first use).
COPY --from=build --chown=65532:65532 /out/logs /var/lib/zc-ops/logs
ENV OPS_ADDR=:8110 OPS_LOG_DIR=/var/lib/zc-ops/logs
EXPOSE 8110 5514/udp
USER nonroot
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s CMD ["/ops", "healthcheck"]
ENTRYPOINT ["/ops"]
