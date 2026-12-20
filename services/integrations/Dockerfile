# Build: docker build -t zenconnect/integrations services/integrations
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/integrations ./cmd/integrations \
 && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/mockcourier ./cmd/mockcourier

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/integrations /integrations
# Synthetic courier/payments API for the phase 3a test (not started by default; see cmd/mockcourier).
COPY --from=build /out/mockcourier /mockcourier
ENV INTEGRATIONS_ADDR=:8095
EXPOSE 8095
USER nonroot
ENTRYPOINT ["/integrations"]
