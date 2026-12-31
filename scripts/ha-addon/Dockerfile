FROM ghcr.io/music-assistant/server:dev

COPY providers /app/physualizer-providers
COPY entrypoint.sh /app/physualizer-entrypoint.sh

ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/app/physualizer-entrypoint.sh"]
