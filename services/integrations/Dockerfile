# Build: docker build -t zenconnect/integrations services/integrations
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/integrations ./cmd/integrations

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/integrations /integrations
ENV INTEGRATIONS_ADDR=:8095
EXPOSE 8095
USER nonroot
ENTRYPOINT ["/integrations"]
