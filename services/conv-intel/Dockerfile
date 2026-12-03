# Build: docker build -t zenconnect/conv-intel services/conv-intel
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/conv-intel ./cmd/conv-intel

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/conv-intel /conv-intel
ENV CONV_INTEL_ADDR=:8102
EXPOSE 8102
USER nonroot
ENTRYPOINT ["/conv-intel"]
