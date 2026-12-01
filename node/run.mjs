#!/usr/bin/env node
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createKernel, nodeFs } from "unkernel";
import { fetchCommands, fetchProxyArgs, fetchProxyEnv, startFetchProxy } from "../common/fetch-network.mjs";
import { guest } from "../common/guest.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultImage = path.join(here, "..", "dist", "vivliostyle.ext4");
const defaultCpus = Math.min(4, availableParallelism());

const usage = `使い方: node node/run.mjs [オプション] [--] [ARG...]

ARG... はゲスト内のエントリポイント（既定は ${guest.entrypoint}）への引数です。
\`-\` で始まる引数を与えるときは \`--\` で区切ってください。

オプション:
  --image <path>       distro イメージ（既定: dist/vivliostyle.ext4）
  --data <hostdir>     ゲストの ${guest.cwd} にマウントするディレクトリ（既定: .）
  --cpus <n>           ゲストの CPU 数（既定: ${defaultCpus}）
  --memory <MiB>       ゲストのメモリ（既定: 2048）
  --env <KEY=VALUE>    ゲストのプログラムに与える環境変数（複数指定可）
  --entrypoint <cmd>   エントリポイントを差し替える
  --user <name>        実行ユーザを差し替える（既定: ${guest.user}）
  --net                ゲスト内のfetchプロキシを起動し、外部のHTTP/HTTPSをホストの
                       fetch()で取得する。プログラムにはプロキシ用の環境変数を与え、
                       ${guest.entrypoint} build / preview にはプロキシ用の引数も追加する
  --no-jit            aarch64 の JIT を使わず解釈実行だけにする
  --console            カーネルのコンソール出力を stderr に表示する
  -h, --help           このヘルプ`;

const { values, positionals } = parseArgs({
  options: {
    image: { type: "string", default: defaultImage },
    data: { type: "string", default: "." },
    cpus: { type: "string", default: String(defaultCpus) },
    memory: { type: "string", default: "2048" },
    env: { type: "string", multiple: true, default: [] },
    entrypoint: { type: "string", default: guest.entrypoint },
    user: { type: "string", default: guest.user },
    net: { type: "boolean", default: false },
    "no-jit": { type: "boolean", default: false },
    console: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
  allowPositionals: true,
});

if (values.help) {
  console.log(usage);
  process.exit(0);
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

function positiveInteger(name) {
  const n = Number(values[name]);
  if (!Number.isInteger(n) || n < 1) fail(`--${name} は 1 以上の整数で指定してください: ${values[name]}`);
  return n;
}

if (!existsSync(values.image)) {
  fail(`distro イメージがありません: ${values.image}\n\`npm run image\` で生成してください。`);
}

const extraEnv = Object.fromEntries(values.env.map((entry) => {
  const at = entry.indexOf("=");
  if (at < 1) fail(`--env は KEY=VALUE の形式で指定してください: ${entry}`);
  return [entry.slice(0, at), entry.slice(at + 1)];
}));

const vm = await createKernel({
  distro: values.image,
  memoryMiB: positiveInteger("memory"),
  cpus: positiveInteger("cpus"),
  worker: true,
  jit: !values["no-jit"],
  mounts: { [guest.cwd]: nodeFs(path.resolve(values.data)) },
  commands: fetchCommands,
});
if (values.console) vm.onOutput((bytes) => process.stderr.write(bytes));

const args = [...positionals];
if (values.net) {
  await startFetchProxy(vm, (line) => console.error(`[fetch-proxy] ${line}`));
  const usesBrowser = values.entrypoint === guest.entrypoint && ["build", "preview"].includes(args[0]);
  if (usesBrowser) args.push(...fetchProxyArgs);
}

const proc = await vm.spawn(values.entrypoint, args, {
  pty: false,
  user: values.user,
  cwd: guest.cwd,
  env: { ...guest.env, ...(values.net ? fetchProxyEnv : {}), ...extraEnv },
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => proc.kill(signal));
}

async function forward(stream, out) {
  for await (const chunk of stream) out.write(chunk);
}
const [ended] = await Promise.all([
  proc.ended,
  forward(proc.stdout, process.stdout),
  forward(proc.stderr, process.stderr),
]);

vm.stop();
await vm.exited;

switch (ended.type) {
  case "exit":
    process.exit(ended.code);
  case "signal":
    process.exit(128 + ended.signal);
  default:
    console.error(`ゲストのプログラムとの接続が終了しました（${ended.type}）`);
    process.exit(1);
}
