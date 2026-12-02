# Build: docker build -t zenconnect/ai-gateway services/ai-gateway
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ai-gateway ./cmd/ai-gateway

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/ai-gateway /ai-gateway
COPY config/policy.dev.json /etc/ai-gateway/policy.json
ENV AI_GATEWAY_POLICY_FILE=/etc/ai-gateway/policy.json AI_GATEWAY_ADDR=:8091
EXPOSE 8091
USER nonroot
ENTRYPOINT ["/ai-gateway"]
