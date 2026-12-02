# Build: docker build -t zenconnect/device-provisioning services/device-provisioning
FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/device-provisioning ./cmd/device-provisioning

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/device-provisioning /device-provisioning
ENV PROV_ADMIN_ADDR=:8094 PROV_PHONE_HTTPS_ADDR=:8096 PROV_PHONE_HTTP_ADDR=:8097
EXPOSE 8094 8096 8097
USER nonroot
ENTRYPOINT ["/device-provisioning"]
