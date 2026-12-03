# Lunch Tracker server: small static binary on a distroless base.
#   docker build -t lunch-tracker --build-arg VERSION=v2.2.0 .
# See server/deploy/docker-compose.yml for a ready-to-run setup with HTTPS.

FROM golang:1.25 AS build
WORKDIR /src
COPY go.mod ./
COPY contract ./contract
COPY extension ./extension
COPY server ./server
ARG VERSION=dev
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w -X main.version=${VERSION}" \
      -o /out/lunch-tracker ./server/cmd/lunch-tracker \
 && mkdir -p /out/data

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/lunch-tracker /lunch-tracker
# The named volume mounted here inherits this ownership (uid 65532 = nonroot).
COPY --from=build --chown=65532:65532 /out/data /data
ENV LUNCH_ADDR=0.0.0.0:5000 \
    LUNCH_DATA_DIR=/data
EXPOSE 5000
VOLUME ["/data"]
ENTRYPOINT ["/lunch-tracker"]
CMD ["serve"]
