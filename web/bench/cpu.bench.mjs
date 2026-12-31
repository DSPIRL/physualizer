import { arch, cpus, platform, release } from "node:os";
import { writeFileSync } from "node:fs";
import { test } from "vitest";
import { cpuWorkloads, FRAMES, SEED, summarize, WARMUP } from "./workloads.ts";

test("CPU baseline", () => {
  const frames = Number(process.env.BENCH_FRAMES ?? FRAMES);
  const warmup = Number(process.env.BENCH_WARMUP ?? WARMUP);
  if (!Number.isInteger(frames) || frames < 1 || !Number.isInteger(warmup) || warmup < 0) throw new Error("Invalid frame counts");
  const rows = [];
  for (const workload of cpuWorkloads()) {
    for (let frame = 0; frame < warmup; frame++) workload.step(frame);
    const samples = [];
    for (let frame = warmup; frame < warmup + frames; frame++) {
      const start = performance.now();
      workload.step(frame);
      samples.push(performance.now() - start);
    }
    const checksum = workload.checksum();
    if (!Number.isFinite(checksum)) throw new Error(`${workload.name}: invalid checksum`);
    rows.push({ name: workload.name, detail: workload.detail, ...summarize(samples), checksum });
  }
  const result = {
    schema: 1, createdAt: new Date().toISOString(), runtime: process.version,
    host: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model },
    settings: { frames, warmup, seed: SEED, dtSec: 1 / 60, audio: "fixed synthetic stereo", mode: "bounded closure interpreter" },
    rows,
  };
  process.stdout.write(`\n${result.host.cpu}; Node ${result.runtime}; ${warmup} warmup + ${frames} measured frames; seed ${SEED}\n`);
  process.stdout.write(`${"Workload".padEnd(52)} median ms   p95 ms   p99 ms\n`);
  for (const row of rows) process.stdout.write(`${row.name.padEnd(52)} ${row.medianMs.toFixed(4).padStart(9)} ${row.p95Ms.toFixed(4).padStart(9)} ${row.p99Ms.toFixed(4).padStart(8)}\n`);
  if (process.env.BENCH_OUTPUT) writeFileSync(process.env.BENCH_OUTPUT, `${JSON.stringify(result, null, 2)}\n`);
}, 120_000);
