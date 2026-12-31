"""
Connect to the MilkDrop visualizer relay of a Music Assistant server and report what it sends.

Prints the frame types, sizes and cadence for a while, to check the wire format the Physualizer
dev-mode feed client relies on. The token is read from a file so it never appears on the command
line:

    uv run python scripts/milkdrop_probe.py http://localhost:8095 /path/to/token-file [player_id]
"""

import asyncio
import itertools
import json
import statistics
import struct
import sys
import time
from collections import Counter
from pathlib import Path

import aiohttp

WAVEFORM = 22
BEAT = 17
DURATION = 20


async def probe(base_url: str, token: str, player: str | None) -> None:
    """
    Connect, authenticate and summarise the frames received for DURATION seconds.

    :param base_url: The server address, such as http://localhost:8095.
    :param token: A Music Assistant token.
    :param player: The player to visualize, or None for the playing one.
    """
    url = base_url.replace("http", "ws", 1).rstrip("/") + "/milkdrop_visualizer"
    if player:
        url += f"?player={player}"
    kinds: Counter[str] = Counter()
    arrivals: list[float] = []
    stamps: list[int] = []
    sizes: Counter[int] = Counter()
    async with aiohttp.ClientSession() as session, session.ws_connect(url) as ws:
        await ws.send_str(json.dumps({"type": "auth", "token": token}))
        await ws.send_str(json.dumps({"type": "client/time", "payload": {"client_transmitted": 0}}))
        end = time.monotonic() + DURATION
        while (remaining := end - time.monotonic()) > 0:
            try:
                msg = await ws.receive(timeout=remaining)
            except TimeoutError:
                break
            if msg.type == aiohttp.WSMsgType.TEXT:
                data = json.loads(msg.data)
                kinds[f"text:{data.get('type')}"] += 1
                if kinds[f"text:{data.get('type')}"] == 1:
                    print("text", msg.data[:300])
            elif msg.type == aiohttp.WSMsgType.BINARY:
                kind = msg.data[0]
                kinds[f"binary:{kind}"] += 1
                sizes[len(msg.data)] += 1
                if kind == WAVEFORM:
                    arrivals.append(time.monotonic())
                    stamps.append(struct.unpack(">q", msg.data[1:9])[0])
            else:
                print("closed", msg.type, msg.data, msg.extra)
                break
    print("message kinds:", dict(kinds))
    print("binary sizes:", dict(sizes))
    if len(arrivals) > 2:
        gaps = [(b - a) * 1000 for a, b in itertools.pairwise(arrivals)]
        steps = [(b - a) / 1000 for a, b in itertools.pairwise(stamps)]
        print(f"waveform arrival gap ms: median {statistics.median(gaps):.1f}, max {max(gaps):.1f}")
        print(f"waveform timestamp step ms: median {statistics.median(steps):.1f}")
        print(f"waveform frames per second: {len(arrivals) / DURATION:.1f}")


def main() -> int:
    """Run the probe with the command line arguments and return the exit code."""
    if len(sys.argv) not in (3, 4):
        print(__doc__)
        return 2
    token = Path(sys.argv[2]).read_text(encoding="utf-8").strip()
    asyncio.run(probe(sys.argv[1], token, sys.argv[3] if len(sys.argv) == 4 else None))
    return 0


if __name__ == "__main__":
    sys.exit(main())
