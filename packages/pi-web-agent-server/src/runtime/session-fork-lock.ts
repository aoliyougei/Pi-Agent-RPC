import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SessionManager, VERSION } from "@earendil-works/pi-coding-agent";
import type { installSessionManagerLocks } from "./session-manager-lock.js";

let installed = false;

/** Guard upstream's synchronous fork allocation without copying its serialization logic. */
export function installSessionForkLocks(guard: ReturnType<typeof installSessionManagerLocks>) {
  if (VERSION !== "1.11.0" || typeof SessionManager.forkFrom !== "function") throw new Error("Unsupported Pi fork boundary");
  if (installed) throw new Error("Session fork locks are already installed");
  const original = SessionManager.forkFrom;
  SessionManager.forkFrom = function (...args) {
    const input = args[0];
    const source = input === "~" ? homedir() : input.startsWith("~/") ? join(homedir(), input.slice(2))
      : input.startsWith("file://") ? fileURLToPath(input) : input;
    const releaseSource = guard.reserveFile(source);
    const open = fs.openSync;
    let releaseTarget: (() => void) | undefined;
    try {
      // Pi 1.11 creates the target synchronously with wx, then writes through its fd.
      fs.openSync = function (file, flags, ...args) {
        if (flags === "wx") {
          if (releaseTarget || typeof file !== "string") throw new Error("Unsupported Pi fork target");
          releaseTarget = guard.reserveFile(file);
        }
        return open.call(this, file, flags, ...args);
      };
      syncBuiltinESMExports();
      return original.apply(this, args);
    } finally {
      fs.openSync = open;
      syncBuiltinESMExports();
      releaseTarget?.();
      releaseSource();
    }
  };
  installed = true;
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    SessionManager.forkFrom = original;
    installed = false;
  };
}
