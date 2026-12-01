import { forEachLine, guest } from "./guest.mjs";

const proxyScript = "/usr/local/lib/fetch-proxy.mjs";
const proxyPort = 3128;
const proxyUrl = `http://127.0.0.1:${proxyPort}`;
const proxyBypass = "localhost,127.0.0.1";
const caCertificatePath = "/tmp/fetch-proxy-ca.pem";

const forwardedRequestHeaders = new Set(["accept", "accept-language", "content-language", "content-type"]);
const droppedResponseHeaders = new Set([
  "connection",
  "content-encoding",
  "content-length",
  "keep-alive",
  "transfer-encoding",
]);

/**
 * `vivliostyle build` options that send the guest's Chrome through the
 * guest's fetch proxy (see startFetchProxy). Chrome does not know the
 * proxy's certificate authority, hence --ignore-https-errors.
 */
export const fetchProxyArgs = Object.freeze([
  "--proxy-server", proxyUrl,
  "--proxy-bypass", proxyBypass,
  "--ignore-https-errors",
]);

/**
 * Environment that sends guest programs through the guest's fetch proxy
 * (see startFetchProxy): the proxy variables, and for Node.js the switch
 * that makes it follow them and the proxy's certificate authority.
 */
export const fetchProxyEnv = Object.freeze({
  http_proxy: proxyUrl,
  https_proxy: proxyUrl,
  no_proxy: proxyBypass,
  HTTP_PROXY: proxyUrl,
  HTTPS_PROXY: proxyUrl,
  NO_PROXY: proxyBypass,
  NODE_USE_ENV_PROXY: "1",
  NODE_EXTRA_CA_CERTS: caCertificatePath,
});

/**
 * The host command behind the guest's fetch proxy: answers one HTTP
 * request with the host's fetch(). It reads a line of JSON
 * ({ url, method, headers }) and the request body from stdin, and writes
 * a line of JSON ({ status, statusText, headers }) and the response body
 * to stdout. Of the request headers only the CORS-safelisted ones are
 * forwarded, so that a browser host makes no preflight request; a failed
 * fetch is answered with status 502.
 */
async function hostFetch({ stdin, stdout }) {
  const input = new Uint8Array(await new Response(stdin).arrayBuffer());
  const headEnd = input.indexOf(0x0a);
  const { url, method, headers } = JSON.parse(new TextDecoder().decode(input.subarray(0, headEnd)));
  const body = input.subarray(headEnd + 1);

  let response;
  try {
    response = await fetch(url, {
      method,
      headers: Object.entries(headers).filter(([name]) => forwardedRequestHeaders.has(name)),
      body: body.length > 0 ? body : undefined,
      mode: "cors",
      credentials: "omit",
    });
  } catch (error) {
    response = new Response(`${url}: ${error.message}\n`, { status: 502, statusText: "Bad Gateway" });
  }

  const writer = stdout.getWriter();
  await writer.write(`${JSON.stringify({
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers].filter(([name]) => !droppedResponseHeaders.has(name)).flat(),
  })}\n`);
  writer.releaseLock();
  await response.body?.pipeTo(stdout);
}

/** createKernel's `commands` that startFetchProxy needs. */
export const fetchCommands = Object.freeze({ "host-fetch": hostFetch });

/**
 * Starts the fetch proxy in the guest of `vm`, a kernel created with
 * fetchCommands, and resolves with its Subprocess once it accepts
 * connections. The proxy listens on the guest's loopback; it has the host
 * fetch the http: and https: requests it gets, terminating TLS itself
 * with certificates of an authority it creates. Programs started with
 * fetchProxyEnv use it. `onLog` is called with each line it writes to
 * stderr.
 */
export async function startFetchProxy(vm, onLog) {
  const proxy = await vm.spawn("node", [proxyScript, String(proxyPort), caCertificatePath], {
    pty: false,
    user: guest.user,
    env: guest.env,
  });
  forEachLine(proxy.stderr, onLog);
  await new Promise((resolve, reject) => {
    forEachLine(proxy.stdout, (line) => {
      if (line === "listening") resolve();
    }).then(() => reject(new Error("the fetch proxy ended before it listened")));
  });
  return proxy;
}
