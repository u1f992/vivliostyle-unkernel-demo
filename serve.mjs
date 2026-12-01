#!/usr/bin/env node
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".md": "text/markdown; charset=utf-8",
  ".ttf": "font/ttf",
};

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

async function regularFile(urlPath, basePath, root) {
  if (!urlPath.startsWith(basePath)) return null;
  const requested = decodeURIComponent(urlPath.slice(basePath.length));
  const relative = requested === "" || requested.endsWith("/") ? `${requested}index.html` : requested;
  const file = path.join(root, path.normalize(relative).replace(/^[/\\]+/, ""));
  if (!file.startsWith(root + path.sep)) return null;
  const info = await stat(file).catch(() => null);
  return info?.isFile() ? { file, size: info.size } : null;
}

/**
 * Serves `root` as a static site on 127.0.0.1 under `basePath` (which
 * ends with a slash) and resolves with the listening server. Single byte
 * ranges are honoured, which the distro image is read with.
 *
 * With `isolated`, responses carry the COOP/COEP headers that make the
 * page cross-origin isolated. `onResponse` is called for each response
 * with `{ path, status, bytes }`, where `path` is relative to `basePath`
 * (the whole path for a request outside it) and `bytes` is the length of
 * the body.
 */
export function startServer({
  port = 8080,
  root = projectRoot,
  basePath = "/",
  isolated = true,
  onResponse,
} = {}) {
  const commonHeaders = isolated ? isolationHeaders : {};
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    const respond = (status, headers, body) => {
      const bytes = Number(headers["Content-Length"] ?? 0);
      const requested = pathname.startsWith(basePath) ? pathname.slice(basePath.length) : pathname;
      onResponse?.({ path: requested, status, bytes });
      res.writeHead(status, { ...commonHeaders, ...headers });
      if (body && req.method !== "HEAD") body.pipe(res);
      else res.end();
    };

    const found = await regularFile(pathname, basePath, path.resolve(root));
    if (!found) {
      respond(404, {});
      return;
    }
    const { file, size } = found;
    const headers = {
      "Content-Type": contentTypes[path.extname(file)] ?? "application/octet-stream",
      "Accept-Ranges": "bytes",
    };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (!range) {
      respond(200, { ...headers, "Content-Length": size }, createReadStream(file));
      return;
    }
    const start = Number(range[1]);
    const end = range[2] === "" ? size - 1 : Math.min(Number(range[2]), size - 1);
    if (start > end) {
      respond(416, { ...headers, "Content-Range": `bytes */${size}` });
      return;
    }
    respond(206, {
      ...headers,
      "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${size}`,
    }, createReadStream(file, { start, end }));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      root: { type: "string", default: projectRoot },
      "base-path": { type: "string", default: "/" },
      "no-isolation": { type: "boolean", default: false },
    },
  });
  const server = await startServer({
    port: Number(process.env.PORT ?? 8080),
    root: values.root,
    basePath: values["base-path"],
    isolated: !values["no-isolation"],
  });
  console.log(`http://localhost:${server.address().port}${values["base-path"]}`);
}
