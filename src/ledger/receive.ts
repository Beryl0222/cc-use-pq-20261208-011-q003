import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { interpret, matchesHeader } from "../register/intake.js";
import { Registry } from "../register/registry.js";
import type { Source } from "../register/registry.js";
import { RegistryBook } from "../register/editions.js";
import { CsvParser } from "../tabular/csv.js";
import type { CsvEvent } from "../tabular/csv.js";
import { Documents, syncDirectory } from "./documents.js";
import { LIMITS, RequestError } from "./contracts.js";
import type { DocumentId, ImportResult, IndexedRow, IntakeLimits, Manifest } from "./contracts.js";

async function append(file: FileHandle, content: Buffer | string): Promise<void> {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await file.write(bytes, written, bytes.byteLength - written, null);
    if (!bytesWritten) throw new Error("写入归档失败");
    written += bytesWritten;
  }
}

class DocumentIntake {
  private readonly hash = createHash("sha256");
  private readonly parser: CsvParser;
  private bytes = 0;
  private counts = { admitted: 0, rejected: 0, indexed: 0 };
  private problem: Manifest["problem"];
  private readonly acceptedAt: string;

  constructor(
    private readonly registry: Registry,
    private readonly source: Source,
    private readonly limits: IntakeLimits,
    now: () => string = () => new Date().toISOString(),
  ) {
    this.parser = new CsvParser({ recordBytes: limits.recordBytes, fields: limits.fields });
    this.acceptedAt = now();
  }

  async copy(
    input: AsyncIterable<Uint8Array>,
    raw: FileHandle,
    index: FileHandle,
  ): Promise<Manifest> {
    for await (const chunk of input) {
      if (chunk.byteLength > this.limits.uploadBytes - this.bytes) {
        throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
      }
      const data = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      this.bytes += data.byteLength;
      this.hash.update(data);
      await append(raw, data);
      if (this.problem) continue;
      for (const event of this.parser.push(data)) {
        await this.index(event, index);
        if (this.problem) break;
      }
    }
    if (!this.problem) {
      const fault = this.parser.finish();
      if (fault) await this.index(fault, index);
      else if (this.counts.indexed === 0) this.problem = "missing_header";
    }
    await raw.sync();
    await index.sync();
    return {
      source: this.source.id,
      digest: this.hash.digest("hex"),
      schema: 1,
      registry: this.registry.fingerprint,
      acceptedAt: this.acceptedAt,
      ...(this.registry.edition !== undefined ? { registryEdition: this.registry.edition } : {}),
      status: this.problem ? "quarantined" : "indexed",
      counts: this.counts,
      bytes: this.bytes,
      ...(this.problem ? { problem: this.problem } : {}),
    };
  }

  private async index(event: CsvEvent, output: FileHandle): Promise<void> {
    let row: IndexedRow;
    if (event.kind === "fault") {
      this.problem = event.code;
      row = event;
    } else if (event.index === 1) {
      const matches = matchesHeader(event.fields);
      if (!matches) this.problem = "incorrect_header";
      row = { kind: "header", index: event.index, span: event.span, matches };
    } else {
      row = interpret(event, this.source, this.registry);
      this.counts[row.kind]++;
    }
    this.counts.indexed++;
    await append(output, JSON.stringify(row) + "\n");
  }
}

export interface LedgerEditionOptions {
  /** 新登记是否立即成为后续接收与复核使用的当前版本，默认 true。 */
  activate?: boolean;
  /** 是否把登记快照写入归档的 registries/ 目录，默认 true。 */
  persist?: boolean;
}

export class Ledger {
  readonly documents: Documents;
  readonly limits: IntakeLimits;
  private readonly book: RegistryBook;
  private activeRegistry: Registry;

  constructor(
    registry: Registry,
    root: string,
    limits: IntakeLimits = LIMITS,
    book?: RegistryBook,
  ) {
    this.activeRegistry = registry;
    this.limits = limits;
    this.book = book ?? new RegistryBook(registry);
    // 只有显式提供登记簿时才开启多版本解析；传统三参构造保持单登记强绑定。
    this.documents = new Documents(root, registry.fingerprint, limits.catalogSize,
      book ? { resolveRegistry: fingerprint => this.book.has(fingerprint) } : undefined);
  }

  /** 当前用于接收新材料和默认复核的登记版本（换版后随之切换）。 */
  get registry(): Registry {
    return this.activeRegistry;
  }

  get registryBook(): RegistryBook {
    return this.book;
  }

  async initialize(): Promise<void> {
    await this.documents.open();
  }

  /** 接收一份新的登记换版：校验通过后加入版本簿、快照入归档，
   *  并按需切换当前版本。整个过程不触碰已归档原件与索引。 */
  async addRegistry(input: unknown | Registry, options: LedgerEditionOptions = {}): Promise<Registry> {
    let registry: Registry;
    if (input instanceof Registry) {
      registry = input;
    } else {
      try {
        registry = new Registry(input);
      } catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError(400, "registry_invalid",
          error instanceof Error ? `登记换版被拒绝：${error.message}` : "登记换版内容无效");
      }
    }
    this.book.add(registry);
    this.documents.setRegistryResolver(fingerprint => this.book.has(fingerprint));
    if (options.activate !== false) {
      this.activeRegistry = registry;
      this.documents.setRegistryFingerprint(registry.fingerprint);
    }
    if (options.persist !== false) {
      await this.book.save(this.documents.archiveRoot);
    }
    return registry;
  }

  /** addRegistry 的同义入口：接收换版登记。 */
  receiveRegistry(input: unknown | Registry, options?: LedgerEditionOptions): Promise<Registry> {
    return this.addRegistry(input, options);
  }

  /** 取某份归档回执当时绑定的登记版本；登记簿中没有时回落到当前登记。 */
  async registryForDocument(id: DocumentId): Promise<Registry> {
    const manifest = await this.documents.manifest(id);
    return this.book.get(manifest.registry) ?? this.activeRegistry;
  }

  async ingest(sourceId: string, input: AsyncIterable<Uint8Array>): Promise<ImportResult> {
    const source = this.registry.source(sourceId);
    if (!source) throw new RequestError(404, "source_missing", "来源未登记");
    const stage = await this.documents.createStage();
    try {
      const raw = await open(join(stage, "original.csv"), "wx", 0o600);
      let manifest: Manifest;
      try {
        const index = await open(join(stage, "index.ndjson"), "wx", 0o600);
        try {
          manifest = await new DocumentIntake(this.registry, source, this.limits).copy(input, raw, index);
        } finally {
          await index.close();
        }
      } finally {
        await raw.close();
      }
      const receipt = await open(join(stage, "manifest.json"), "wx", 0o600);
      try {
        await receipt.writeFile(JSON.stringify(manifest) + "\n");
        await receipt.sync();
      } finally {
        await receipt.close();
      }
      await syncDirectory(stage);
      if (await this.documents.publish(stage, manifest)) return { manifest, replay: false };
      return { manifest: await this.documents.manifest(manifest), replay: true };
    } finally {
      await this.documents.discardStage(stage);
    }
  }
}
