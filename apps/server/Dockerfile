# The release workflow supplies binaries built on Ubuntu 24.04 runners in
# amd64/deskfleet-server and arm64/deskfleet-server beneath the build context,
# alongside the same release's Web build in web/.
FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl jq libgcc-s1 \
    && rm -rf /var/lib/apt/lists/*

ARG TARGETARCH
COPY --chmod=755 ${TARGETARCH}/deskfleet-server /usr/local/bin/deskfleet-server
COPY web/ /usr/share/deskfleet/web/

ENV DESKFLEET_BIND_ADDR=0.0.0.0:8080
ENV DESKFLEET_WEB_DIRECTORY=/usr/share/deskfleet/web
USER 10001:10001
EXPOSE 8080
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/deskfleet-server"]
