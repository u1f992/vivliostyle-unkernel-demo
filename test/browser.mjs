#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { startServer } from "../serve.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const { values: options } = parseArgs({
  options: {
    site: { type: "boolean", default: false },
    net: { type: "boolean", default: false },
  },
});
const chromePath = process.env.CHROME ?? "google-chrome";
const outName = `${options.site ? "site" : "browser"}${options.net ? "-net" : ""}.pdf`;
const outPath = process.env.OUT_PDF ?? path.join(here, outName);
const webfontManuscript = path.join(here, "..", "example", "webfont.md");
const webfontName = "BIZUDPMincho";
const timeoutMs = Number(process.env.TIMEOUT_MS ?? 30 * 60 * 1000);

const startedAt = performance.now();
function log(...args) {
  console.log(`${((performance.now() - startedAt) / 1000).toFixed(1).padStart(7)}s`, ...args);
}

async function launchChrome(profileDir) {
  const chrome = spawn(chromePath, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const endpoint = await new Promise((resolve, reject) => {
    chrome.once("error", reject);
    chrome.once("exit", (code) => reject(new Error(`${chromePath} exited with code ${code}`)));
    createInterface({ input: chrome.stderr }).on("line", (line) => {
      const match = /^DevTools listening on (ws:\/\/\S+)$/.exec(line);
      if (match) resolve(match[1]);
    });
  });
  return { chrome, endpoint };
}

async function connect(endpoint) {
  const socket = new WebSocket(endpoint);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error(`cannot connect to ${endpoint}`)), { once: true });
  });
  const pending = new Map();
  let lastId = 0;
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  return {
    send(method, params = {}, sessionId) {
      const id = ++lastId;
      socket.send(JSON.stringify({ id, method, params, sessionId }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    close: () => socket.close(),
  };
}

async function openPage(browser, url) {
  const { targetId } = await browser.send("Target.createTarget", { url });
  const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
  return async function evaluate(expression) {
    const { result, exceptionDetails } = await browser.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }, sessionId);
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
}

async function waitForStatus(evaluate, isDone) {
  const deadline = performance.now() + timeoutMs;
  let last = null;
  let lastFailure = null;
  for (;;) {
    const state = await evaluate(`({
      status: document.getElementById("status")?.textContent ?? "",
      ready: document.getElementById("build")?.disabled === false,
    })`).catch((error) => {
      if (error.message !== lastFailure) {
        lastFailure = error.message;
        log("[evaluate]", error.message);
      }
      return { status: last ?? "", ready: false };
    });
    if (state.status !== last) {
      last = state.status;
      log("[status]", state.status);
    }
    if (state.status.startsWith("エラー")) throw new Error(state.status);
    if (isDone(state)) return state;
    if (performance.now() > deadline) throw new Error(`timeout: ${state.status}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const pdfAsBase64 = `(async () => {
  const response = await fetch(document.getElementById("download").href);
  const bytes = new Uint8Array(await response.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
})()`;

const partRequests = { count: 0, bytes: 0 };
const failedPaths = new Set();
const basePath = options.site ? "/vivliostyle-unkernel-demo/" : "/";
const server = await startServer({
  port: 0,
  ...(options.site ? { root: path.join(here, "..", "site"), basePath, isolated: false } : {}),
  onResponse({ path: requested, status, bytes }) {
    if (status >= 400) failedPaths.add(`${status} ${requested}`);
    if (status === 206 && /\.part\d+$/.test(requested)) {
      partRequests.count++;
      partRequests.bytes += bytes;
    }
  },
});
const profileDir = await mkdtemp(path.join(tmpdir(), "vivliostyle-unkernel-demo-"));
let chrome;
let browser;
let exitCode = 0;
try {
  const launched = await launchChrome(profileDir);
  chrome = launched.chrome;
  browser = await connect(launched.endpoint);
  const evaluate = await openPage(browser, `http://127.0.0.1:${server.address().port}${basePath}`);

  await waitForStatus(evaluate, (state) => state.ready);
  const isolated = await evaluate("globalThis.crossOriginIsolated");
  log("crossOriginIsolated:", isolated);
  if (!isolated) throw new Error("the page is not cross-origin isolated");
  if (options.net) {
    const manuscript = await readFile(webfontManuscript, "utf8");
    await evaluate(`document.getElementById("manuscript").value = ${JSON.stringify(manuscript)}`);
    await evaluate(`document.getElementById("net").checked = true`);
  }
  await evaluate(`document.getElementById("build").click()`);
  await waitForStatus(evaluate, (state) => state.status.startsWith("完了"));

  const pdf = Buffer.from(await evaluate(pdfAsBase64), "base64");
  await writeFile(outPath, pdf);
  log(`saved ${outPath} (${pdf.length} bytes)`);
  if (options.net && !pdf.includes(webfontName)) {
    throw new Error(`the PDF does not embed ${webfontName}`);
  }
  if (options.site) {
    log(`image parts: ${partRequests.count} range requests, ${(partRequests.bytes / 2 ** 20).toFixed(1)} MiB`);
    if (partRequests.count === 0) throw new Error("the image was not read from its parts");
  }
  if (failedPaths.size > 0) log("failed requests:", [...failedPaths].join(", "));
} catch (error) {
  console.error(error);
  exitCode = 1;
} finally {
  browser?.close();
  chrome?.kill();
  server.close();
  server.closeAllConnections();
  await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(exitCode);
