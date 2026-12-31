import { describe, expect, it } from "vitest";
import { GpuTimer } from "./gputimer";

function fakeGl(options: { extension: boolean; disjoint?: boolean }) {
  const results = new Map<object, number>();
  const available = new Set<object>();
  let elapsed = 2_000_000;
  const gl = {
    QUERY_RESULT_AVAILABLE: 1,
    QUERY_RESULT: 2,
    getExtension: () => (options.extension ? { TIME_ELAPSED_EXT: 10, GPU_DISJOINT_EXT: 11 } : null),
    createQuery: () => ({}),
    beginQuery: () => undefined,
    endQuery: () => undefined,
    getParameter: () => options.disjoint ?? false,
    getQueryParameter: (query: object, pname: number) => (pname === 1 ? available.has(query) : (results.get(query) ?? 0)),
  };
  return {
    gl: gl as unknown as WebGL2RenderingContext,
    finishAll: (queries: Iterable<object>) => {
      for (const q of queries) {
        available.add(q);
        results.set(q, elapsed);
      }
    },
    setElapsed: (ns: number) => {
      elapsed = ns;
    },
    created: [] as object[],
    wrap(): void {
      const create = gl.createQuery;
      gl.createQuery = () => {
        const q = create();
        this.created.push(q);
        return q;
      };
    },
  };
}

describe("GpuTimer", () => {
  it("reports nothing without the timer extension", () => {
    const { gl } = fakeGl({ extension: false });
    const timer = new GpuTimer(gl);
    timer.begin();
    timer.end();
    expect(timer.supported).toBe(false);
    expect(timer.ms).toBeNull();
  });

  it("reads finished queries in milliseconds and smooths them", () => {
    const fake = fakeGl({ extension: true });
    fake.wrap();
    const timer = new GpuTimer(fake.gl);
    timer.begin();
    timer.end();
    expect(timer.ms).toBeNull();
    fake.finishAll(fake.created);
    timer.begin();
    timer.end();
    expect(timer.ms).toBeCloseTo(2);
    fake.setElapsed(12_000_000);
    fake.finishAll(fake.created);
    timer.begin();
    timer.end();
    expect(timer.ms).toBeGreaterThan(2);
    expect(timer.ms).toBeLessThan(12);
  });

  it("drops results from a disjoint period", () => {
    const fake = fakeGl({ extension: true, disjoint: true });
    fake.wrap();
    const timer = new GpuTimer(fake.gl);
    timer.begin();
    timer.end();
    fake.finishAll(fake.created);
    timer.begin();
    timer.end();
    expect(timer.ms).toBeNull();
  });

  it("stops issuing queries while too many are pending", () => {
    const fake = fakeGl({ extension: true });
    fake.wrap();
    const timer = new GpuTimer(fake.gl);
    for (let i = 0; i < 10; i++) {
      timer.begin();
      timer.end();
    }
    expect(fake.created.length).toBe(4);
  });
});
