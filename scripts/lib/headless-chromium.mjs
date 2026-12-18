// Loads a page in a throwaway headless Chromium and polls a page expression until it
// returns a non-null value. Used for public pages behind a JavaScript bot challenge,
// where a plain fetch only sees the challenge.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const NIX_CHROMIUM = "/run/current-system/sw/bin/chromium";
// The default headless user agent ("HeadlessChrome") never clears the bot challenge.
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36";

function chromiumPath() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  return fs.existsSync(NIX_CHROMIUM) ? NIX_CHROMIUM : "chromium";
}

function devtoolsEndpoint(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let log = "";
    const timer = setTimeout(() => reject(new Error(`chromium did not start: ${log.slice(-300)}`)), timeoutMs);
    child.stderr.on("data", (chunk) => {
      log += chunk;
      const match = log.match(/DevTools listening on (ws:\/\/\S+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`chromium exited (${code}): ${log.slice(-300)}`));
    });
  });
}

function cdpClient(socket) {
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const waiter = message.id && pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result);
  });
  return (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
}

/**
 * @param {string} url
 * @param {string} expression page-side expression; the first non-null result is returned
 * @param {{ timeoutMs?: number }} [options]
 */
export async function evaluateRendered(url, expression, { timeoutMs = 45000 } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "mx-chromium-"));
  const child = spawn(
    chromiumPath(),
    ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-debugging-port=0", `--user-agent=${USER_AGENT}`, `--user-data-dir=${profile}`, "about:blank"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let socket;
  try {
    const endpoint = await devtoolsEndpoint(child, 20000);
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("devtools socket failed")), { once: true });
    });
    const send = cdpClient(socket);
    const { targetId } = await send("Target.createTarget", { url });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      try {
        const { result } = await send("Runtime.evaluate", { expression, returnByValue: true }, sessionId);
        if (result.value != null) return result.value;
      } catch {
        // The challenge reloads the page; evaluation fails while the context is replaced.
      }
    }
    throw new Error(`${url}: page not ready after ${timeoutMs}ms`);
  } finally {
    socket?.close();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGKILL");
      await exited;
    }
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
