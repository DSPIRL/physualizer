import { describe, expect, it } from "vitest";
import { BEAT_FRAME, WAVEFORM_FRAME, parseBinaryFrame, parseTextMessage } from "./frames";

function binary(type: number, timestampUs: bigint, payload: number[]): ArrayBuffer {
  const buffer = new ArrayBuffer(9 + payload.length);
  const view = new DataView(buffer);
  view.setUint8(0, type);
  view.setBigInt64(1, timestampUs, false);
  payload.forEach((value, i) => view.setUint8(9 + i, value));
  return buffer;
}

describe("parseBinaryFrame", () => {
  it("decodes a waveform frame to signed floats", () => {
    const payload = new Array<number>(1024).fill(128);
    payload[0] = 0;
    payload[1] = 255;
    const frame = parseBinaryFrame(binary(WAVEFORM_FRAME, 1_301_757_980_758n, payload));
    expect(frame?.kind).toBe("waveform");
    if (frame?.kind !== "waveform") return;
    expect(frame.timestampUs).toBe(1_301_757_980_758);
    expect(frame.samples[0]).toBe(-1);
    expect(frame.samples[1]).toBeCloseTo(127 / 128);
    expect(frame.samples[2]).toBe(0);
  });

  it("decodes beat frames with the downbeat flag", () => {
    expect(parseBinaryFrame(binary(BEAT_FRAME, 5n, [1]))).toEqual({
      kind: "beat",
      timestampUs: 5,
      downbeat: true,
    });
    expect(parseBinaryFrame(binary(BEAT_FRAME, 5n, [0]))).toMatchObject({ downbeat: false });
  });

  it("rejects malformed and unknown frames", () => {
    expect(parseBinaryFrame(new ArrayBuffer(4))).toBeNull();
    expect(parseBinaryFrame(binary(WAVEFORM_FRAME, 1n, [1, 2, 3]))).toBeNull();
    expect(parseBinaryFrame(binary(BEAT_FRAME, 1n, []))).toBeNull();
    expect(parseBinaryFrame(binary(99, 1n, [1]))).toBeNull();
  });
});

describe("parseTextMessage", () => {
  it("reads the messages the relay sends on connect", () => {
    expect(parseTextMessage('{"type": "auth_ok"}')).toEqual({ type: "auth_ok" });
    expect(
      parseTextMessage(
        '{"type":"stream/start","payload":{"visualizer":{"types":["waveform","beat","color"]}}}',
      ),
    ).toEqual({ type: "stream/start" });
    expect(
      parseTextMessage(
        '{"type":"server/time","payload":{"client_transmitted":0,"server_received":1301757980758,"server_transmitted":1301757980760}}',
      ),
    ).toEqual({
      type: "server/time",
      clientTransmitted: 0,
      serverReceived: 1301757980758,
      serverTransmitted: 1301757980760,
    });
  });

  it("keeps only valid palette colours", () => {
    expect(
      parseTextMessage('{"type":"color","payload":{"primary":[1,2,3],"accent":null,"bad":[1]}}'),
    ).toEqual({ type: "color", palette: { primary: [1, 2, 3], accent: null, bad: null } });
  });

  it("returns the relay's error message", () => {
    expect(parseTextMessage('{"type":"error","message":"no such player"}')).toEqual({
      type: "error",
      message: "no such player",
    });
  });

  it("rejects invalid JSON, unknown types and incomplete time replies", () => {
    expect(parseTextMessage("not json")).toBeNull();
    expect(parseTextMessage('{"type":"mystery"}')).toBeNull();
    expect(parseTextMessage('{"type":"server/time","payload":{"client_transmitted":1}}')).toBeNull();
  });
});
