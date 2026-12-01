import { checkSupport, createKernel, MemoryFs } from "./node_modules/unkernel/dist/web.mjs";
import { forEachLine, guest } from "./common/guest.mjs";

const manuscriptEl = document.getElementById("manuscript");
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

async function boot() {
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
    log: appendLog,
  });
  return { vm, data };
}

async function build({ vm, data }) {
  data.rm(`/${outputName}`, { force: true });
  data.writeFile(`/${manuscriptName}`, manuscriptEl.value);

  const started = performance.now();
  const proc = await vm.spawn(
    guest.entrypoint,
    ["build", manuscriptName, "-o", outputName, "-t", "3600"],
    { pty: false, user: guest.user, cwd: guest.cwd, env: guest.env },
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
  setStatus("起動しました。Build PDFを押してください。");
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
