# Build: docker build -t zenconnect/acd services/acd
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/acd ./cmd/acd

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/acd /acd
ENV ACD_ADDR=:8093
EXPOSE 8093
USER nonroot
ENTRYPOINT ["/acd"]
