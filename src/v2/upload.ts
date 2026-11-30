import { DurableObject } from "cloudflare:workers";
import { importExpiry, runImport, type ImportInput } from "../v3/import";
import { ToolError, githubDiagnostics, githubStatus } from "./errors";
import { base64ToBytes, digest, utf8 } from "./bytes";
import { CHUNK_BYTES, MAX_BLOB_BYTES } from "./limits";

const TTL_MS = 60 * 60 * 1000;

type Manifest = {
  repository: string;
  bytes: number;
  sha256: string;
  expiresAt: number;
  next: number;
  sealed: boolean;
};

type UploadRequest =
  | { action: "begin"; repository: string; bytes: number; sha256: string }
  | { action: "chunk"; index: number; base64?: string; text?: string }
  | { action: "status" | "seal" }
  | { action: "read"; repository: string };

type Failure = { error: string; message: string };
type UploadResult = Manifest | Failure | { data: Uint8Array<ArrayBuffer> };

function fail(error: string, message: string): Failure {
  return { error, message };
}

/** One object per upload, named by OAuth client and a server-generated UUID. */
export class UploadSession extends DurableObject {
  private importBusy = false;

  /** Same existing namespace, separate client/job IDs; no binding migration. */
  async runSourceImport(input: ImportInput, token: string) {
    if (this.importBusy) return { isError: true, value: { code: "import_busy", message: "Another request is advancing this job; retry status." } };
    this.importBusy = true;
    try { return { isError: false, value: await runImport(this.ctx.storage, input, token) }; }
    catch (error) {
      return { isError: true, value: error instanceof ToolError ? { code: error.code, message: error.message, ...error.details } : { code: "import_error", message: "Import did not complete. Resume or inspect status before retrying.", github_status: githubStatus(error), ...githubDiagnostics(error) } };
    } finally { this.importBusy = false; }
  }

  async run(request: UploadRequest): Promise<UploadResult> {
    const storage = this.ctx.storage;
    if (request.action === "chunk") {
      let incoming: Uint8Array<ArrayBuffer>;
      try {
        incoming = request.text !== undefined ? utf8.encode(request.text) : base64ToBytes(request.base64 ?? "");
      } catch {
        return fail("invalid_base64", "Use padded standard base64 or UTF-8 text.");
      }
      return storage.transaction(async (txn) => {
        const manifest = await txn.get<Manifest>("manifest");
        if (!manifest || manifest.expiresAt <= Date.now()) return fail("upload_expired", "Upload not found or expired.");
        const key = `chunk:${request.index}`;
        if (request.index < manifest.next) {
          const previous = await txn.get<Uint8Array>(key);
          if (previous && previous.toBase64() === incoming.toBase64()) return manifest;
          return fail("chunk_conflict", "This index already contains different bytes.");
        }
        const remaining = manifest.bytes - manifest.next * CHUNK_BYTES;
        if (manifest.sealed || request.index !== manifest.next || remaining <= 0) {
          return fail("unexpected_chunk", `Check upload status for the next index (${manifest.next}).`);
        }
        if (incoming.length !== Math.min(CHUNK_BYTES, remaining)) {
          return fail("chunk_size", "Use the advertised chunk size, except for the final remainder.");
        }
        manifest.next++;
        await txn.put({ [key]: incoming, manifest });
        return manifest;
      });
    }
    if (request.action === "begin") {
      if (!Number.isSafeInteger(request.bytes) || request.bytes < 0 || request.bytes > MAX_BLOB_BYTES) {
        return fail("upload_size", "Upload byte count is outside the supported range.");
      }
      const manifest: Manifest = {
        repository: request.repository, bytes: request.bytes, sha256: request.sha256,
        expiresAt: Date.now() + TTL_MS, next: 0, sealed: false,
      };
      return storage.transaction(async (txn) => {
        if (await txn.get("manifest")) return fail("upload_exists", "Upload already exists.");
        await txn.setAlarm(manifest.expiresAt);
        await txn.put("manifest", manifest);
        return manifest;
      });
    }

    const manifest = await storage.get<Manifest>("manifest");
    if (!manifest || manifest.expiresAt <= Date.now()) return fail("upload_expired", "Upload not found or expired.");
    if (request.action === "status" || (request.action === "seal" && manifest.sealed)) return manifest;
    if (request.action === "read" && (!manifest.sealed || manifest.repository !== request.repository)) {
      return fail("invalid_upload", "Seal the upload first and use it in its original repository.");
    }
    const count = Math.ceil(manifest.bytes / CHUNK_BYTES);
    if (manifest.next !== count) return fail("upload_incomplete", "Send all chunks before sealing.");
    const keys = Array.from({ length: count }, (_, index) => `chunk:${index}`);
    const chunks = keys.length ? await storage.get<Uint8Array>(keys) : new Map<string, Uint8Array>();
    const data = new Uint8Array(manifest.bytes);
    for (const [index, key] of keys.entries()) {
      const chunk = chunks.get(key);
      if (!chunk) return fail("upload_expired", "Upload not found or expired.");
      data.set(chunk, index * CHUNK_BYTES);
    }
    if (request.action === "read") return { data };
    if (await digest("SHA-256", data) !== manifest.sha256) {
      return fail("digest_mismatch", "Reassembled bytes did not match SHA-256. Start a new upload.");
    }
    return storage.transaction(async (txn) => {
      const current = await txn.get<Manifest>("manifest");
      if (!current || current.expiresAt <= Date.now()) return fail("upload_expired", "Upload not found or expired.");
      current.sealed = true;
      await txn.put("manifest", current);
      return current;
    });
  }

  async alarm(): Promise<void> {
    // Upload and import use distinct object names. Never expire a live import checkpoint mid-step.
    const expiry=await importExpiry(this.ctx.storage);
    if(this.importBusy || (expiry!==undefined&&expiry>Date.now())) {await this.ctx.storage.setAlarm(Math.max(Date.now()+60000,expiry??0));return;}
    await this.ctx.storage.deleteAll();
  }
}
