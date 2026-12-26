// One BADR bot at a time — the SAME lock file as the Python app:
//   %LOCALAPPDATA%\MedAfrica\badr_bot.lock   (or BADR_LOCK_DIR)
// Python opens the file and calls msvcrt.locking(handle, LK_NBLCK, 1), i.e. a
// Windows byte-range lock on byte 0 of an open handle. FILE_SHARE_READ/WRITE
// opens still succeed, so a plain exclusive-open file would NOT conflict with
// Python. Instead a small PowerShell helper takes the same byte-range lock
// (FileStream.Lock(0, 1)) and holds it while its stdin stays open — stdin is a
// pipe owned by this Node process, so when the job ends (or Node dies) the
// pipe closes and the helper exits, releasing the lock.
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createLogger } = require("../utils/logger");

const logger = createLogger("BADRLock");

const PS_LOCK = `
$ErrorActionPreference = 'Stop'
try {
  $fs = [System.IO.FileStream]::new($env:BADR_LOCK_PATH, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::ReadWrite)
} catch {
  [Console]::Out.WriteLine('ERROR ' + $_.Exception.Message)
  return
}
try {
  [void]$fs.Lock(0, 1)
} catch {
  [Console]::Out.WriteLine('BUSY')
  $fs.Close()
  return
}
[Console]::Out.WriteLine('LOCKED')
[Console]::Out.Flush()
try { [void][Console]::In.ReadToEnd() } catch {}
try { $fs.Unlock(0, 1) } catch {}
$fs.Close()
`;

function lockFilePath() {
  const base =
    process.env.BADR_LOCK_DIR ||
    path.join(process.env.LOCALAPPDATA || os.homedir(), "MedAfrica");
  return path.join(base, "badr_bot.lock");
}

/**
 * Try to take the shared BADR run lock.
 * @returns {Promise<null | {file: string, release: () => void, degraded?: boolean}>}
 *   null = another bot holds the lock (caller must refuse the run).
 */
async function acquireRunLock() {
  const file = lockFilePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } catch {
    /* ignore */
  }

  let child;
  try {
    child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        PS_LOCK,
      ],
      {
        env: { ...process.env, BADR_LOCK_PATH: file },
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: true,
      },
    );
  } catch (e) {
    logger.warn("BADR lock helper could not start — continuing without lock", { err: e.message });
    return { file, release() {}, degraded: true };
  }

  const answer = await new Promise((resolve) => {
    let buf = "";
    let done = false;
    const finish = (v) => {
      if (!done) {
        done = true;
        resolve(v);
      }
    };
    const timer = setTimeout(() => finish("TIMEOUT"), 15000);
    if (timer.unref) timer.unref();
    child.stdout.on("data", (d) => {
      buf += d.toString();
      const i = buf.indexOf("\n");
      if (i >= 0) finish(buf.slice(0, i).trim());
    });
    child.on("error", (e) => finish("ERROR " + e.message));
    child.on("exit", (c) => finish(buf.trim() || `EXIT ${c}`));
  });

  if (answer === "LOCKED") {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        child.stdin.end();
      } catch {
        /* ignore */
      }
      const t = setTimeout(() => {
        try {
          child.kill();
        } catch {
          /* ignore */
        }
      }, 3000);
      if (t.unref) t.unref();
    };
    return { file, release };
  }

  try {
    child.kill();
  } catch {
    /* ignore */
  }
  if (answer === "BUSY") return null;
  // Like the Python app (acquire_run_lock): a broken lock mechanism must not
  // block the whole app — log loudly and continue unlocked.
  logger.warn("BADR lock unavailable — continuing without the shared lock", { file, answer });
  return { file, release() {}, degraded: true };
}

module.exports = {
  lockFilePath,
  acquireRunLock,
};
