import type { MessageKey, Translator } from "../i18n";
import { sanitizeSwitch, type SwitchMode, type SwitchSettings } from "../preset/policy";

export interface AutoSwitchOptions {
  readonly t: Translator;
  readonly settings: () => SwitchSettings;
  readonly onChange: (settings: SwitchSettings) => void;
  readonly lowPower: boolean;
  readonly lowPowerLock: "url" | "storage" | null;
  readonly onLowPower: (on: boolean) => boolean;
}

const MODES: readonly SwitchMode[] = ["manual", "timer", "track", "downbeat"];

const MODE_KEYS: Readonly<Record<SwitchMode, MessageKey>> = {
  manual: "browser.mode_manual",
  timer: "browser.mode_timer",
  track: "browser.mode_track",
  downbeat: "browser.mode_downbeat",
};

function field(text: string, control: HTMLElement, className = "switch-field"): HTMLLabelElement {
  const label = document.createElement("label");
  label.className = className;
  const caption = document.createElement("span");
  caption.textContent = text;
  if (control instanceof HTMLInputElement && control.type === "checkbox") label.append(control, caption);
  else label.append(caption, control);
  return label;
}

let nextId = 0;

export class AutoSwitchControls {
  readonly element: HTMLDetailsElement;
  private readonly mode: HTMLSelectElement;
  private readonly interval: HTMLInputElement;
  private readonly intervalField: HTMLElement;
  private readonly favourites: HTMLInputElement;

  constructor(private readonly options: AutoSwitchOptions) {
    const { t } = options;
    const details = document.createElement("details");
    details.className = "browser-footer";
    const summary = document.createElement("summary");
    summary.textContent = t.t("browser.settings");
    this.mode = document.createElement("select");
    for (const mode of MODES) {
      const option = document.createElement("option");
      option.value = mode;
      option.textContent = t.t(MODE_KEYS[mode]);
      this.mode.append(option);
    }
    this.interval = document.createElement("input");
    this.interval.type = "number";
    this.interval.min = "5";
    this.interval.max = "3600";
    this.interval.step = "5";
    this.interval.inputMode = "numeric";
    this.favourites = document.createElement("input");
    this.favourites.type = "checkbox";
    const power = document.createElement("input");
    power.type = "checkbox";
    power.checked = options.lowPower;
    power.disabled = options.lowPowerLock !== null;
    const powerHint = document.createElement("p");
    powerHint.className = "switch-hint";
    powerHint.id = `switch-power-hint-${nextId++}`;
    const lockKeys = { url: "browser.low_power_url", storage: "browser.low_power_storage" } as const;
    powerHint.textContent = t.t(options.lowPowerLock ? lockKeys[options.lowPowerLock] : "browser.low_power_hint");
    power.setAttribute("aria-describedby", powerHint.id);
    this.intervalField = field(t.t("browser.interval"), this.interval);
    const commit = () => {
      const current = options.settings();
      const seconds = Number(this.interval.value);
      options.onChange(
        sanitizeSwitch({
          mode: this.mode.value,
          intervalSec: Number.isFinite(seconds) && this.interval.value !== "" ? seconds : current.intervalSec,
          random: current.random,
          favouritesOnly: this.favourites.checked,
        }),
      );
      this.refresh(true);
    };
    this.mode.addEventListener("change", commit);
    this.interval.addEventListener("change", commit);
    this.favourites.addEventListener("change", commit);
    power.addEventListener("change", () => {
      if (options.onLowPower(power.checked)) return;
      power.checked = !power.checked;
      powerHint.textContent = t.t("browser.low_power_failed");
      powerHint.classList.add("switch-error");
    });
    const body = document.createElement("div");
    body.className = "switch-body";
    body.append(
      field(t.t("browser.mode"), this.mode),
      this.intervalField,
      field(t.t("browser.favourites_only"), this.favourites, "switch-check"),
      field(t.t("browser.low_power"), power, "switch-check"),
      powerHint,
    );
    details.append(summary, body);
    this.element = details;
    this.refresh();
  }

  refresh(force = false): void {
    const settings = this.options.settings();
    this.mode.value = settings.mode;
    if (force || this.element.ownerDocument.activeElement !== this.interval) this.interval.value = String(settings.intervalSec);
    this.intervalField.hidden = settings.mode === "manual" || settings.mode === "track";
    this.favourites.checked = settings.favouritesOnly;
  }
}
