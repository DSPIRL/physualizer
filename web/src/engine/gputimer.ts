interface TimerExtension {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

const MAX_PENDING = 4;
const SMOOTHING = 0.1;

export class GpuTimer {
  ms: number | null = null;
  private readonly ext: TimerExtension | null;
  private readonly pending: WebGLQuery[] = [];
  private readonly free: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly onSample?: (ms: number) => void) {
    this.ext = gl.getExtension("EXT_disjoint_timer_query_webgl2") as TimerExtension | null;
  }

  get supported(): boolean {
    return this.ext !== null;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  begin(): void {
    if (this.ext === null || this.active !== null || this.pending.length >= MAX_PENDING) return;
    const query = this.free.pop() ?? this.gl.createQuery();
    if (query === null) return;
    this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, query);
    this.active = query;
  }

  end(): void {
    if (this.ext === null || this.active === null) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push(this.active);
    this.active = null;
    this.poll();
  }

  reset(): void {
    this.pending.length = 0;
    this.free.length = 0;
    this.active = null;
    this.ms = null;
  }

  dispose(): void {
    if (this.active !== null && this.ext !== null) this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    for (const query of [...this.pending, ...this.free, ...(this.active === null ? [] : [this.active])]) this.gl.deleteQuery(query);
    this.reset();
  }

  poll(): void {
    const ext = this.ext;
    if (ext === null) return;
    const gl = this.gl;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT) as boolean;
    if (disjoint) {
      for (const query of this.pending) gl.deleteQuery(query);
      this.pending.length = 0;
      return;
    }
    while (this.pending.length > 0) {
      const query = this.pending[0] as WebGLQuery;
      if (!(gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) as boolean)) break;
      this.pending.shift();
      const ms = (gl.getQueryParameter(query, gl.QUERY_RESULT) as number) / 1e6;
      this.ms = this.ms === null ? ms : this.ms + (ms - this.ms) * SMOOTHING;
      this.onSample?.(ms);
      this.free.push(query);
    }
  }
}
