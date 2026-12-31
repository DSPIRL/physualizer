import { defineConfig } from "vitest/config";

export default defineConfig({ test: { include: ["bench/cpu.bench.mjs"], fileParallelism: false, maxWorkers: 1 } });
