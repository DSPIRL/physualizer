import { offsetAt, type StudioDiagnostic } from "./diagnostics";

export interface EditorMark {
  readonly line: number;
  readonly column: number | null;
  readonly length: number;
  readonly message: string;
}

export function marksFor(diagnostics: readonly StudioDiagnostic[]): EditorMark[] {
  return diagnostics.flatMap((d) => (d.line === null ? [] : [{ line: d.line, column: d.column, length: d.length, message: d.message }]));
}

export function markRanges(text: string, marks: readonly EditorMark[]): { start: number; end: number; message: string }[] {
  const ranges = marks.map((mark) => {
    const lineStart = offsetAt(text, mark.line, 1);
    const lineEnd = text.indexOf("\n", lineStart) < 0 ? text.length : text.indexOf("\n", lineStart);
    if (mark.column === null || mark.length <= 0) return { start: lineStart, end: Math.max(lineStart, lineEnd), message: mark.message };
    const start = Math.min(offsetAt(text, mark.line, mark.column), text.length);
    return { start, end: Math.min(text.length, Math.max(start + mark.length, start + 1)), message: mark.message };
  });
  ranges.sort((a, b) => a.start - b.start);
  const merged: { start: number; end: number; message: string }[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start < last.end) {
      last.end = Math.max(last.end, range.end);
      last.message += `\n${range.message}`;
    } else merged.push({ ...range });
  }
  return merged;
}

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);

export class CodeEditor {
  readonly element: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  private readonly gutter: HTMLElement;
  private readonly backdrop: HTMLElement;
  private marks: readonly EditorMark[] = [];
  private escapeArmed = false;

  constructor(
    label: string,
    private readonly onInput: (text: string) => void,
    private readonly onEscapeChange: (armed: boolean) => void = () => undefined,
  ) {
    const root = document.createElement("div");
    root.className = "editor";
    this.gutter = document.createElement("div");
    this.gutter.className = "editor-gutter";
    this.gutter.setAttribute("aria-hidden", "true");
    const body = document.createElement("div");
    body.className = "editor-body";
    this.backdrop = document.createElement("pre");
    this.backdrop.className = "editor-backdrop";
    this.backdrop.setAttribute("aria-hidden", "true");
    this.textarea = document.createElement("textarea");
    this.textarea.className = "editor-input";
    this.textarea.spellcheck = false;
    this.textarea.wrap = "off";
    this.textarea.setAttribute("autocapitalize", "off");
    this.textarea.setAttribute("autocomplete", "off");
    this.textarea.setAttribute("aria-label", label);
    body.append(this.backdrop, this.textarea);
    root.append(this.gutter, body);
    this.element = root;
    this.textarea.addEventListener("input", () => {
      this.render();
      onInput(this.textarea.value);
    });
    this.textarea.addEventListener("scroll", () => this.syncScroll());
    this.textarea.addEventListener("blur", () => this.setEscaped(false));
    this.textarea.addEventListener("pointerdown", () => this.setEscaped(false));
    this.textarea.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        this.setEscaped(true);
        return;
      }
      if (MODIFIER_KEYS.has(event.key)) return;
      if (event.key === "Tab" && this.escaped) {
        this.setEscaped(false);
        return;
      }
      this.setEscaped(false);
      if (event.key !== "Tab" || event.ctrlKey || event.metaKey || event.altKey || this.textarea.readOnly) return;
      event.preventDefault();
      const { selectionStart, selectionEnd, value } = this.textarea;
      if (event.shiftKey) {
        const lineStart = value.lastIndexOf("\n", selectionStart - 1) + 1;
        if (value.startsWith("  ", lineStart)) {
          this.textarea.setRangeText("", lineStart, lineStart + 2, "preserve");
        }
      } else this.textarea.setRangeText("  ", selectionStart, selectionEnd, "end");
      this.render();
      onInput(this.textarea.value);
    });
  }

  get escaped(): boolean {
    return this.escapeArmed;
  }

  get value(): string {
    return this.textarea.value;
  }

  set value(text: string) {
    if (text === this.textarea.value) return;
    this.textarea.value = text;
    this.render();
  }

  set readOnly(value: boolean) {
    this.textarea.readOnly = value;
  }

  get readOnly(): boolean {
    return this.textarea.readOnly;
  }

  insert(text: string, caret = text.length): void {
    if (this.textarea.readOnly) return;
    const { selectionStart, selectionEnd } = this.textarea;
    this.textarea.focus();
    this.textarea.setRangeText(text, selectionStart, selectionEnd, "start");
    const at = selectionStart + Math.max(0, Math.min(text.length, caret));
    this.textarea.setSelectionRange(at, at);
    this.render();
    this.onInput(this.textarea.value);
  }

  setMarks(marks: readonly EditorMark[]): void {
    this.marks = marks;
    this.render();
  }

  reveal(line: number, column: number | null, length: number): void {
    const text = this.textarea.value;
    const start = offsetAt(text, line, column ?? 1);
    this.textarea.focus();
    this.textarea.setSelectionRange(start, Math.min(text.length, start + Math.max(0, length)));
    const lineHeight = parseFloat(getComputedStyle(this.textarea).lineHeight) || 18;
    this.textarea.scrollTop = Math.max(0, (line - 4) * lineHeight);
    this.syncScroll();
  }

  private setEscaped(value: boolean): void {
    if (this.escapeArmed === value) return;
    this.escapeArmed = value;
    this.element.classList.toggle("escaped", value);
    this.onEscapeChange(value);
  }

  private render(): void {
    const text = this.textarea.value;
    const lines = text.split("\n").length;
    const errorLines = new Map<number, string>();
    for (const mark of this.marks) errorLines.set(mark.line, [errorLines.get(mark.line), mark.message].filter(Boolean).join("\n"));
    this.gutter.replaceChildren(
      ...Array.from({ length: lines }, (_, i) => {
        const row = document.createElement("div");
        row.textContent = String(i + 1);
        const message = errorLines.get(i + 1);
        if (message) {
          row.className = "error";
          row.title = message;
        }
        return row;
      }),
    );
    const parts: (string | HTMLElement)[] = [];
    let position = 0;
    for (const range of markRanges(text, this.marks)) {
      if (range.start < position) continue;
      parts.push(text.slice(position, range.start));
      const mark = document.createElement("mark");
      mark.textContent = text.slice(range.start, range.end) || " ";
      mark.title = range.message;
      parts.push(mark);
      position = range.end;
    }
    parts.push(text.slice(position) + "\n");
    this.backdrop.replaceChildren(...parts);
    this.syncScroll();
  }

  private syncScroll(): void {
    this.backdrop.scrollTop = this.textarea.scrollTop;
    this.backdrop.scrollLeft = this.textarea.scrollLeft;
    this.gutter.scrollTop = this.textarea.scrollTop;
  }
}
