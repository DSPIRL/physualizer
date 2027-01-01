FROM ghcr.io/music-assistant/server:2.12.0b4

COPY providers /app/physualizer-providers
COPY entrypoint.sh /app/physualizer-entrypoint.sh

ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/app/physualizer-entrypoint.sh"]
