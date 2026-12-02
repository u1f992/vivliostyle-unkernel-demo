const imageUrl = new URL("dist/vivliostyle.ext4", self.registration.scope);
const manifestUrl = new URL("dist/vivliostyle.ext4.parts.json", self.registration.scope);

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

function withIsolation(response) {
  if (response.type === "opaque" || response.type === "opaqueredirect") return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(isolationHeaders)) headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

let manifestLoading;
function loadManifest() {
  manifestLoading ??= fetch(manifestUrl, { cache: "no-cache" })
    .then((response) => (response.ok ? response.json() : null))
    .catch((error) => {
      manifestLoading = undefined;
      throw error;
    });
  return manifestLoading;
}

function requestedRange(header, size) {
  if (header === null) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d+)-(\d*)$/.exec(header);
  if (!match) return null;
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end ? { start, end, partial: true } : null;
}

function partSegments({ partSize, parts }, start, end) {
  const segments = [];
  for (let index = Math.floor(start / partSize); index * partSize <= end; index++) {
    const offset = index * partSize;
    segments.push({
      url: new URL(parts[index], manifestUrl),
      from: Math.max(start, offset) - offset,
      to: Math.min(end, offset + partSize - 1) - offset,
    });
  }
  return segments;
}

async function openUncached({ url, from, to }) {
  const response = await fetch(url, { headers: { Range: `bytes=${from}-${to}` }, cache: "no-store" });
  if (response.status !== 206) {
    await response.body?.cancel();
    throw new Error(`${url}: bytes ${from}-${to}: HTTP ${response.status}`);
  }
  return response.body.getReader();
}

// GitHub Pages serves one part with ETags that differ between its servers.
// The browser cache asks for the bytes it lacks with If-Range, and a server
// whose ETag differs answers with 200 and the whole part. The cache then
// either passes the 200 on or ends a 206 body short of the requested range.
// A request that bypasses the cache carries no If-Range.
async function openSegment(segment) {
  const { url, from, to } = segment;
  const response = await fetch(url, { headers: { Range: `bytes=${from}-${to}` } });
  if (response.status === 206) return response.body.getReader();
  await response.body?.cancel();
  if (response.status === 200) return openUncached(segment);
  throw new Error(`${url}: bytes ${from}-${to}: HTTP ${response.status}`);
}

function concatenated(firstReader, [firstSegment, ...remainingSegments]) {
  let reader = firstReader;
  let segment = firstSegment;
  let position = segment.from;
  let resumed = false;
  return new ReadableStream({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          segment = remainingSegments.shift();
          if (!segment) {
            controller.close();
            return;
          }
          position = segment.from;
          resumed = false;
          reader = await openSegment(segment);
        }
        const { done, value } = await reader.read();
        if (!done) {
          position += value.length;
          controller.enqueue(value);
          return;
        }
        if (position > segment.to) {
          reader = null;
        } else if (resumed) {
          throw new Error(`${segment.url}: bytes ${position}-${segment.to}: missing from the response body`);
        } else {
          resumed = true;
          reader = await openUncached({ ...segment, from: position });
        }
      }
    },
    cancel(reason) {
      return reader?.cancel(reason);
    },
  });
}

async function imageResponse(request) {
  const manifest = await loadManifest();
  if (!manifest) return withIsolation(await fetch(request));

  const { size } = manifest;
  const range = requestedRange(request.headers.get("range"), size);
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: { ...isolationHeaders, "Content-Range": `bytes */${size}` },
    });
  }
  const { start, end, partial } = range;
  const headers = {
    ...isolationHeaders,
    "Content-Type": "application/octet-stream",
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
  };
  if (partial) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
  const status = partial ? 206 : 200;
  if (request.method === "HEAD") return new Response(null, { status, headers });

  const segments = partSegments(manifest, start, end);
  return new Response(concatenated(await openSegment(segments[0]), segments), { status, headers });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Chrome's DevTools issues only-if-cached requests whose mode a service
  // worker's fetch() rejects.
  if (request.cache === "only-if-cached" && request.mode !== "same-origin") return;

  const isImage = url.pathname === imageUrl.pathname;
  event.respondWith(
    (isImage ? imageResponse(request) : fetch(request).then(withIsolation)).catch(
      (error) => new Response(String(error), { status: 502, headers: isolationHeaders }),
    ),
  );
});
