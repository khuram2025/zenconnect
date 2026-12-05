# Build: docker build -t zenconnect/collab services/collab
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/collab ./cmd/collab

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/collab /collab
ENV COLLAB_ADDR=:8107
EXPOSE 8107
USER nonroot
ENTRYPOINT ["/collab"]
