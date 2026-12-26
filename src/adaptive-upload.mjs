import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export function validBudget(row, now) {
  return row?.v === 1 && Number.isFinite(row.at) && Number.isFinite(row.expires)
    && row.at <= now && now < row.expires && row.expires <= row.at + 35
    && (row.source === "mini" && [3, 10, 20].includes(row.cap)
      || row.source === "claw" && [3, 10].includes(row.cap)
      || row.source === "unknown" && row.cap === 3);
}

export async function readBudget(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 2048 || stat.uid !== process.getuid() || (stat.mode & 0o022)) return;
    const data = Buffer.alloc(2049);
    const { bytesRead } = await handle.read(data);
    if (bytesRead === stat.size) return JSON.parse(data.toString("utf8", 0, bytesRead));
  } finally {
    await handle.close();
  }
}

// No file IO in the FIFO. A stalled refresh cannot extend an old budget.
export function adaptiveBudget(env = process.env) {
  if (env.MODEL_ROUTER_ADAPTIVE_UPLOAD !== "1" || !process.getuid) return;
  const file = join(homedir(), ".local/state/wan-quality/status.json");
  let current;
  let busy = false;
  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      const row = await readBudget(file);
      current = validBudget(row, Date.now() / 1000) ? row : undefined;
    } catch {
      current = undefined;
    } finally {
      busy = false;
    }
  }
  void refresh();
  setInterval(refresh, 1000).unref();
  return () => validBudget(current, Date.now() / 1000) ? current.cap : 3;
}
