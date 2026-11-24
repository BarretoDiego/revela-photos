import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

export interface StoragePaths {
  rootDir: string;
  libraryDir: string;
  thumbsDir: string;
  previewsDir: string;
  streamsDir: string;
  uploadsDir: string;
}

export class MediaStorage {
  public readonly paths: StoragePaths;

  constructor(dataDir: string) {
    this.paths = {
      rootDir: path.resolve(dataDir),
      libraryDir: path.join(path.resolve(dataDir), "library"),
      thumbsDir: path.join(path.resolve(dataDir), "cache", "thumbs"),
      previewsDir: path.join(path.resolve(dataDir), "cache", "previews"),
      streamsDir: path.join(path.resolve(dataDir), "cache", "streams"),
      uploadsDir: path.join(path.resolve(dataDir), "tmp", "uploads"),
    };
    for (const dir of Object.values(this.paths)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  public sanitizeFilename(filename: string): string {
    const base = path.basename(filename).replace(/[^\w.\-() ]+/g, "_").trim();
    const cleaned = base.replace(/\s+/g, "_").slice(0, 120);
    return cleaned || "asset.bin";
  }

  /**
   * Computes canonical homelab relative path: library/YYYY/MM/<sha256>_<name>
   */
  public computeOriginalRelPath(takenAtIso: string, sha256: string, originalFilename: string): string {
    const date = new Date(takenAtIso);
    const valid = !Number.isNaN(date.getTime());
    const year = valid ? String(date.getUTCFullYear()) : "unknown";
    const month = valid ? String(date.getUTCMonth() + 1).padStart(2, "0") : "00";
    const safeName = this.sanitizeFilename(originalFilename);
    const hash = sha256.toLowerCase();
    return path.posix.join("library", year, month, `${hash}_${safeName}`);
  }

  public resolveRelPath(relPath: string): string {
    const full = path.resolve(this.paths.rootDir, relPath);
    if (!full.startsWith(this.paths.rootDir + path.sep) && full !== this.paths.rootDir) {
      throw new Error("Path traversal blocked");
    }
    return full;
  }

  public writeOriginalFromFile(tempFilePath: string, relPath: string): void {
    const target = this.resolveRelPath(relPath);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const staging = `${target}.${randomUUID()}.tmp`;
    try {
      try {
        fs.linkSync(tempFilePath, staging);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EXDEV" && code !== "ENOTSUP" && code !== "EPERM") throw error;
        fs.copyFileSync(tempFilePath, staging);
      }
      this.syncPath(staging);
      fs.renameSync(staging, target);
      this.syncPath(path.dirname(target));
    } finally {
      fs.rmSync(staging, { force: true });
    }
  }

  private syncPath(filename: string): void {
    const fd = fs.openSync(filename, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  public computeFileSha256(filePath: string): Promise<{ sha256: string; sizeBytes: number }> {
    return new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      let sizeBytes = 0;
      const stream = fs.createReadStream(filePath);
      stream.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        sizeBytes += buf.length;
        hash.update(buf);
      });
      stream.on("error", reject);
      stream.on("end", () => resolve({ sha256: hash.digest("hex"), sizeBytes }));
    });
  }

  public computeBufferSha256(buffer: Buffer): string {
    return createHash("sha256").update(buffer).digest("hex");
  }

  public verifyOriginalIntegrity(relPath: string, expectedSha256: string): Promise<boolean> {
    const full = this.resolveRelPath(relPath);
    if (!fs.existsSync(full)) return Promise.resolve(false);
    return this.computeFileSha256(full)
      .then(({ sha256 }) => sha256.toLowerCase() === expectedSha256.toLowerCase())
      .catch(() => false);
  }
}
