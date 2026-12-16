// Write a file so a crash or a second process never leaves half a file behind: write to a temporary name, then rename.
// The folder is created private (0700) and the file private (0600): everything written here is the user's own data.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export async function atomicWrite(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, content, { mode: 0o600 });
  await fs.rename(tmp, file);
}
