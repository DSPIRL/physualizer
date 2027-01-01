import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "vite";

const chromePath = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const server = await createServer({ configFile: new URL("../vite.config.ts", import.meta.url).pathname, server: { host: "127.0.0.1", port: 0, hmr: false, watch: null }, logLevel: "error" });
await server.listen();
const address = server.httpServer.address();
const profile = mkdtempSync(join(tmpdir(), "physualizer-flash-"));
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn(chromePath, ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "about:blank"], { stdio: "ignore" });
let code = 1;
try {
  let target;
  for (let i = 0; i < 100 && !target; i++) {
    await sleep(200);
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page"); } catch {}
  }
  if (!target) throw new Error("Chrome did not start; set CHROME_PATH");
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve) => ws.addEventListener("open", resolve));
  let id = 0;
  const waiting = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  });
  const send = (method, params = {}) => new Promise((resolve) => { const n = ++id; waiting.set(n, resolve); ws.send(JSON.stringify({ id: n, method, params })); });
  const read = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result?.result?.value;
  await send("Page.navigate", { url: `http://127.0.0.1:${address.port}/bench/flash.html${process.env.FLASH_QUERY ? `?${process.env.FLASH_QUERY}` : ""}` });
  for (let i = 0; i < 150 && (await read("document.querySelector('#status')?.textContent")) !== "Ready."; i++) await sleep(200);
  await read("document.querySelector('#run').click()");
  let status = "";
  const deadline = Date.now() + Number(process.env.FLASH_TIMEOUT_SEC ?? 3600) * 1000;
  while (Date.now() < deadline) {
    await sleep(2000);
    status = (await read("document.querySelector('#status').textContent")) ?? "";
    if (status.startsWith("Finished") || status.startsWith("Error")) break;
  }
  const rows = JSON.parse((await read("document.querySelector('#results').textContent")) || "[]");
  if (process.env.FLASH_OUTPUT) writeFileSync(process.env.FLASH_OUTPUT, `${JSON.stringify(rows, null, 2)}\n`);
  for (const row of rows) {
    const verdict = row.passed === null ? "info" : row.passed ? "pass" : "FAIL";
    process.stdout.write(`${verdict.padEnd(5)} ${row.limiter.padEnd(3)} ${row.size.padEnd(10)} ${row.scenario.padEnd(80)} x${String(row.coverage).padEnd(5)} area in ${String(row.inputArea).padEnd(5)} out ${String(row.outputArea).padEnd(5)} diff ${row.maxDifference}${row.settleSec === undefined ? "" : ` settle ${row.settleSec} s, peak changed ${row.peakChanged}`}\n`);
  }
  process.stdout.write(`${status}\n`);
  code = status.startsWith("Finished: 0 failed") ? 0 : 1;
  ws.close();
} finally {
  chrome.kill();
  await server.close();
  await sleep(500);
  rmSync(profile, { recursive: true, force: true });
}
process.exit(code);
