import { checkSupport, createKernel, MemoryFs } from "./node_modules/unkernel/dist/web.mjs";
import { fetchCommands, fetchProxyArgs, fetchProxyEnv, startFetchProxy } from "./common/fetch-network.mjs";
import { forEachLine, guest } from "./common/guest.mjs";

const manuscriptEl = document.getElementById("manuscript");
const netEl = document.getElementById("net");
const buildEl = document.getElementById("build");
const downloadEl = document.getElementById("download");
const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");

const exampleFiles = ["NotoSerif-Regular.ttf"];
const manuscriptName = "manuscript.md";
const outputName = "out.pdf";

function setStatus(text) {
  statusEl.textContent = text;
}

function appendLog(line) {
  logEl.append(line + "\n");
  logEl.scrollTop = logEl.scrollHeight;
}

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status} ${response.statusText}`);
  return new Uint8Array(await response.arrayBuffer());
}

const reloadedKey = "reloadedForIsolation";

/**
 * Puts the page under sw.js and, where the server sent no COOP/COEP
 * headers, reloads it once so that the document itself comes through the
 * service worker, which adds them. Resolves once the page can go on;
 * never resolves when it reloads.
 */
async function underServiceWorker() {
  const { serviceWorker } = navigator;
  if (!serviceWorker) return;
  const claimed = new Promise((resolve) => {
    serviceWorker.addEventListener("controllerchange", resolve, { once: true });
  });
  await serviceWorker.register("sw.js");
  await serviceWorker.ready;
  if (!serviceWorker.controller) {
    await Promise.race([claimed, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
  if (globalThis.crossOriginIsolated || sessionStorage.getItem(reloadedKey)) {
    sessionStorage.removeItem(reloadedKey);
    return;
  }
  sessionStorage.setItem(reloadedKey, "1");
  setStatus("cross-origin isolationを有効にするため再読み込みします…");
  // Chrome keeps this document in its back/forward cache and restores it
  // when the page that replaced it is reloaded.
  addEventListener("pageshow", (event) => {
    if (event.persisted) location.reload();
  });
  location.reload();
  await new Promise(() => {});
}

async function boot() {
  await underServiceWorker();
  const support = await checkSupport();
  if (!support.ok) throw new Error(support.problems.join("\n"));

  const data = new MemoryFs();
  const [manuscript] = await Promise.all([
    fetchBytes(`example/${manuscriptName}`),
    ...exampleFiles.map(async (name) => data.writeFile(`/${name}`, await fetchBytes(`example/${name}`))),
  ]);
  manuscriptEl.value = new TextDecoder().decode(manuscript);

  const isolated = globalThis.crossOriginIsolated === true;
  const vm = await createKernel({
    distro: "dist/vivliostyle.ext4",
    memoryMiB: 2048,
    worker: isolated,
    cpus: isolated ? Math.min(4, Math.max(1, navigator.hardwareConcurrency >> 1)) : 1,
    mounts: { [guest.cwd]: data },
    commands: fetchCommands,
    log: appendLog,
  });
  return { vm, data, fetchProxy: null };
}

async function build(machine) {
  const { vm, data } = machine;
  data.rm(`/${outputName}`, { force: true });
  data.writeFile(`/${manuscriptName}`, manuscriptEl.value);

  const started = performance.now();
  const args = ["build", manuscriptName, "-o", outputName, "-t", "3600"];
  const env = { ...guest.env };
  if (netEl.checked) {
    machine.fetchProxy ??= startFetchProxy(vm, appendLog);
    await machine.fetchProxy;
    args.push(...fetchProxyArgs);
    Object.assign(env, fetchProxyEnv);
  }
  const proc = await vm.spawn(
    guest.entrypoint,
    args,
    { pty: false, user: guest.user, cwd: guest.cwd, env },
  );
  const report = (line) => {
    appendLog(line);
    if (line.trim() !== "") setStatus(line);
  };
  const [ended] = await Promise.all([
    proc.ended,
    forEachLine(proc.stdout, report),
    forEachLine(proc.stderr, report),
  ]);
  if (ended.type !== "exit" || ended.code !== 0) {
    throw new Error(`vivliostyle buildが失敗しました（${JSON.stringify(ended)}）`);
  }

  const pdf = new Blob([data.readFile(`/${outputName}`)], { type: "application/pdf" });
  if (downloadEl.href) URL.revokeObjectURL(downloadEl.href);
  downloadEl.href = URL.createObjectURL(pdf);
  downloadEl.hidden = false;
  downloadEl.click();
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  setStatus(`完了：${outputName}（${pdf.size} bytes、${seconds}秒）`);
}

try {
  const machine = await boot();
  manuscriptEl.disabled = false;
  buildEl.disabled = false;
  setStatus(`起動しました（${machine.vm.stats().cpus} CPU）。Build PDFを押してください。`);
  buildEl.addEventListener("click", async () => {
    buildEl.disabled = true;
    downloadEl.hidden = true;
    setStatus("組版しています…");
    try {
      await build(machine);
    } catch (error) {
      setStatus(`エラー：${error.message}`);
    } finally {
      buildEl.disabled = false;
    }
  });
} catch (error) {
  setStatus(`エラー：${error.message}`);
}
