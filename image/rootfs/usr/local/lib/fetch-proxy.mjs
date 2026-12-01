import { spawn } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";

const [port, caCertificatePath] = process.argv.slice(2);
const hostFetchCommand = "/run/kw/bin/host-fetch";
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  const length = body.length < 0x80
    ? [body.length]
    : body.length < 0x100
      ? [0x81, body.length]
      : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const sequence = (...parts) => der(0x30, ...parts);
const objectId = (hex) => der(0x06, Buffer.from(hex, "hex"));
const booleanTrue = der(0x01, Buffer.from([0xff]));
const ecdsaWithSha256 = sequence(objectId("2a8648ce3d040302"));
const commonNameOf = (name) => sequence(der(0x31, sequence(objectId("550403"), der(0x0c, Buffer.from(name)))));
const validity = sequence(der(0x17, Buffer.from("000101000000Z")), der(0x17, Buffer.from("491231235959Z")));

const basicConstraintsOfAuthority = sequence(objectId("551d13"), booleanTrue, der(0x04, sequence(booleanTrue)));
const subjectAltNameOf = (host) => sequence(objectId("551d11"), der(0x04, sequence(der(0x82, Buffer.from(host)))));

/** An X.509 v3 certificate in PEM with the one given extension. */
function certificate({ subject, issuer, publicKey, signingKey, extension }) {
  const serial = randomBytes(8);
  serial[0] = (serial[0] & 0x7f) | 0x40;
  const toBeSigned = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    ecdsaWithSha256,
    commonNameOf(issuer),
    validity,
    commonNameOf(subject),
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(extension)),
  );
  const signature = der(0x03, Buffer.from([0]), sign("sha256", toBeSigned, signingKey));
  const base64 = sequence(toBeSigned, ecdsaWithSha256, signature).toString("base64");
  return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
}

const authorityName = "fetch-proxy";
const authority = generateKeyPairSync("ec", { namedCurve: "P-256" });
const server = generateKeyPairSync("ec", { namedCurve: "P-256" });
const serverKey = server.privateKey.export({ type: "pkcs8", format: "pem" });

function certificateFor(host) {
  return certificate({
    subject: host,
    issuer: authorityName,
    publicKey: server.publicKey,
    signingKey: authority.privateKey,
    extension: subjectAltNameOf(host),
  });
}

const secureContexts = new Map();
function secureContextFor(host) {
  let context = secureContexts.get(host);
  if (!context) {
    context = tls.createSecureContext({ key: serverKey, cert: certificateFor(host) });
    secureContexts.set(host, context);
  }
  return context;
}

function badGateway(response) {
  if (response.headersSent) response.destroy();
  else response.writeHead(502).end();
}

function forwardToLoopback(url, request, response) {
  const upstream = http.request(url, { method: request.method, headers: request.headers }, (answer) => {
    response.writeHead(answer.statusCode, answer.statusMessage, answer.rawHeaders);
    answer.pipe(response);
  });
  upstream.on("error", () => badGateway(response));
  request.pipe(upstream);
}

/**
 * Has the host fetch `url`: host-fetch takes a line of JSON
 * ({ url, method, headers }) and the request body on stdin, and writes a
 * line of JSON ({ status, statusText, headers }) and the response body to
 * stdout.
 */
function fetchOnHost(url, request, response) {
  const child = spawn(hostFetchCommand, { stdio: ["pipe", "pipe", "inherit"] });
  child.on("error", () => badGateway(response));
  child.on("close", () => {
    if (!response.headersSent) badGateway(response);
  });
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify({ url, method: request.method, headers: request.headers })}\n`);
  request.pipe(child.stdin);

  let received = Buffer.alloc(0);
  const untilHead = (chunk) => {
    received = Buffer.concat([received, chunk]);
    const end = received.indexOf("\n");
    if (end < 0) return;
    child.stdout.off("data", untilHead);
    const { status, statusText, headers } = JSON.parse(received.subarray(0, end));
    response.writeHead(status, statusText, headers);
    response.write(received.subarray(end + 1));
    child.stdout.pipe(response);
  };
  child.stdout.on("data", untilHead);
}

function handle(url, request, response) {
  if (loopbackHosts.has(url.hostname)) forwardToLoopback(url, request, response);
  else fetchOnHost(url.href, request, response);
}

const tlsTerminator = https.createServer({
  key: serverKey,
  cert: certificateFor(authorityName),
  SNICallback: (host, done) => done(null, secureContextFor(host)),
}, (request, response) => {
  handle(new URL(request.url, `https://${request.headers.host}`), request, response);
});

const proxy = http.createServer((request, response) => {
  handle(new URL(request.url, `http://${request.headers.host}`), request, response);
});

const tlsHandshakeRecord = 0x16;

proxy.on("connect", (request, socket, head) => {
  const separator = request.url.lastIndexOf(":");
  const host = request.url.slice(0, separator);
  const targetPort = Number(request.url.slice(separator + 1));
  socket.on("error", () => {});
  if (loopbackHosts.has(host)) {
    const upstream = net.connect(targetPort, host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on("error", () => socket.destroy());
    socket.on("close", () => upstream.destroy());
    return;
  }
  const terminate = (firstBytes) => {
    socket.pause();
    socket.unshift(firstBytes);
    if (firstBytes[0] === tlsHandshakeRecord) {
      tlsTerminator.emit("connection", socket);
    } else {
      proxy.emit("connection", socket);
      socket.resume();
    }
  };
  socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  if (head.length > 0) terminate(head);
  else socket.once("data", terminate);
});

writeFileSync(caCertificatePath, certificate({
  subject: authorityName,
  issuer: authorityName,
  publicKey: authority.publicKey,
  signingKey: authority.privateKey,
  extension: basicConstraintsOfAuthority,
}));
proxy.listen(Number(port), "127.0.0.1", () => console.log("listening"));
