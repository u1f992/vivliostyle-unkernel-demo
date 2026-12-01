#!/usr/bin/env node
import { createReadStream, createWriteStream } from "node:fs";
import { cp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const siteRoot = path.join(projectRoot, "site");
const image = "dist/vivliostyle.ext4";
const partSize = 64 * 2 ** 20;
const hostFileLimit = 100 * 2 ** 20;

const copiedFiles = [
  "index.html",
  "main.js",
  "sw.js",
  "common/fetch-network.mjs",
  "common/guest.mjs",
  "example/manuscript.md",
  "example/NotoSerif-Regular.ttf",
  "node_modules/unkernel/dist/web.mjs",
  "node_modules/unkernel/dist/_chunks/core.mjs",
  "node_modules/unkernel/dist/unkernel.wasm",
  "node_modules/unkernel/LICENSE",
  "node_modules/unkernel/LICENSE-MIT",
  "node_modules/unkernel/THIRD-PARTY.md",
];

async function splitImage() {
  const { size } = await stat(path.join(projectRoot, image));
  const parts = [];
  for (let start = 0; start < size; start += partSize) {
    const name = `${path.basename(image)}.part${String(parts.length).padStart(3, "0")}`;
    await pipeline(
      createReadStream(path.join(projectRoot, image), { start, end: Math.min(start + partSize, size) - 1 }),
      createWriteStream(path.join(siteRoot, path.dirname(image), name)),
    );
    parts.push(name);
  }
  await writeFile(
    path.join(siteRoot, `${image}.parts.json`),
    JSON.stringify({ size, partSize, parts }, null, 2) + "\n",
  );
}

async function fileSizes(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const file = path.join(entry.parentPath, entry.name);
    return { file: path.relative(siteRoot, file), size: (await stat(file)).size };
  }));
}

await rm(siteRoot, { recursive: true, force: true });
for (const file of copiedFiles) {
  await mkdir(path.dirname(path.join(siteRoot, file)), { recursive: true });
  await cp(path.join(projectRoot, file), path.join(siteRoot, file));
}
await mkdir(path.join(siteRoot, path.dirname(image)), { recursive: true });
await splitImage();

const sizes = await fileSizes(siteRoot);
const total = sizes.reduce((sum, { size }) => sum + size, 0);
console.log(`site/: ${sizes.length} files, ${(total / 2 ** 20).toFixed(1)} MiB`);
const oversized = sizes.filter(({ size }) => size > hostFileLimit);
if (oversized.length > 0) {
  for (const { file, size } of oversized) console.error(`${file}: ${size} bytes`);
  console.error(`files above ${hostFileLimit} bytes cannot be hosted on GitHub Pages`);
  process.exit(1);
}
