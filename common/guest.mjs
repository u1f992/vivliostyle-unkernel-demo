/**
 * How programs are started in the guest. The values are the OCI config of
 * the container image the distro image is built from (User, WorkingDir,
 * Entrypoint and Env), which the image's file system does not carry.
 */
export const guest = Object.freeze({
  user: "vivliostyle",
  cwd: "/data",
  entrypoint: "vivliostyle",
  env: Object.freeze({
    PATH: "/opt/vivliostyle-cli/node_modules/.bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  }),
});

/**
 * Calls `onLine` with each line a guest program writes to `stream`
 * (a Subprocess's stdout or stderr), without the line terminator.
 */
export async function forEachLine(stream, onLine) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) onLine(line);
  }
  if (pending !== "") onLine(pending);
}
