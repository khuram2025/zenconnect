# Build: docker build -t zenconnect/channels services/channels
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/channels ./cmd/channels

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/channels /channels
ENV CHANNELS_ADDR=:8100
EXPOSE 8100
USER nonroot
ENTRYPOINT ["/channels"]
