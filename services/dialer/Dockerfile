# Build: docker build -t zenconnect/dialer services/dialer
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/dialer ./cmd/dialer

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/dialer /dialer
ENV DIALER_ADDR=:8105
EXPOSE 8105
USER nonroot
ENTRYPOINT ["/dialer"]
