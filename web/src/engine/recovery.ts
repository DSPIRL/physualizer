import type { LayerConfig } from "./renderer";

export class PresetGuard {
  private readonly quarantined = new Set<string>();

  constructor(readonly fallback: LayerConfig) {}

  isQuarantined(config: LayerConfig): boolean {
    return !config.bundled && this.quarantined.has(config.id);
  }

  quarantine(config: LayerConfig): void {
    if (!config.bundled) this.quarantined.add(config.id);
  }

  afterContextLoss(active: LayerConfig): LayerConfig {
    if (active.bundled) return active;
    this.quarantine(active);
    return this.fallback;
  }

  choose(requested: LayerConfig): LayerConfig {
    return this.isQuarantined(requested) ? this.fallback : requested;
  }

  get quarantinedIds(): readonly string[] {
    return [...this.quarantined];
  }
}
