import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isId } from "../register/registry.js";
import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { deskReport } from "./desk.js";
import { reviewShift } from "./review.js";
import type { ShiftReview } from "./review.js";

type DeskComponent = ReturnType<typeof deskReport>["components"][number];

/** 已经发出的交班单：签发瞬间的完整裁定快照，之后迟到材料或登记换版都不改写它。 */
export interface DeskSlip {
  schema: 1;
  id: string;
  /** 同一交班内按签发顺序递增的单号。 */
  seq: number;
  shift: string;
  area: string;
  /** 交班单实际签发时刻（区别于记录 observed_at 与材料包 acceptedAt）。 */
  issuedAt: string;
  /** 签发时复核所使用的登记版本指纹。 */
  registry: string;
  registryEdition?: string;
  /** 签发时整份 ShiftReview 的摘要，用于证明单据对应哪一次复核收尾。 */
  reviewFingerprint: string;
  note?: string;
  desk: {
    shift: string;
    area: string;
    total: number;
    next: null;
    components: DeskComponent[];
    quarantineCount: number;
  };
}

export interface SlipSummary {
  id: string;
  seq: number;
  shift: string;
  area: string;
  issuedAt: string;
  registry: string;
  registryEdition?: string;
  total: number;
  componentCount: number;
  note?: string;
}

export interface IssueSlipOptions {
  now?: () => string;
  note?: string;
}

function compactTimestamp(timestamp: string): string {
  return timestamp.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

async function atomicJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, path);
}

/** 同一存档目录的签发串行化；独立构造的 SlipStore 实例也共享这把锁。 */
const directoryLocks = new Map<string, Promise<void>>();
function withSlipLock<T>(directory: string, operation: () => Promise<T>): Promise<T> {
  const predecessor = directoryLocks.get(directory) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  directoryLocks.set(directory, gate);
  return (async () => {
    await predecessor;
    try {
      return await operation();
    } finally {
      release();
      if (directoryLocks.get(directory) === gate) directoryLocks.delete(directory);
    }
  })();
}

/** 取不带分页的完整交班待办表；deskReport 单页上限 100，这里沿游标收齐。 */
export function fullDeskReport(review: ShiftReview): DeskSlip["desk"] {
  const components: DeskComponent[] = [];
  let after: string | undefined;
  let total = 0;
  let quarantineCount = 0;
  for (;;) {
    const page = deskReport(review, { limit: 100, ...(after ? { after } : {}) });
    total = page.total;
    quarantineCount = page.quarantineCount;
    components.push(...page.components);
    if (page.next === null) break;
    after = page.next;
  }
  return {
    shift: review.shift,
    area: review.area,
    total,
    next: null,
    components,
    quarantineCount,
  };
}

export class SlipStore {
  private readonly directory: string;

  constructor(archiveRoot: string) {
    this.directory = join(archiveRoot, "slips");
  }

  async open(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
  }

  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    return withSlipLock(this.directory, operation);
  }

  private slipPath(id: string): string {
    if (!isId(id)) throw new RequestError(400, "slip_id", "交班单编号无效");
    return join(this.directory, `${id}.json`);
  }

  async issue(ledger: Ledger, shiftId: string, options: IssueSlipOptions = {}): Promise<DeskSlip> {
    return this.withLock(async () => {
      await this.open();
      const review = await reviewShift(ledger, shiftId);
      const now = options.now ?? (() => new Date().toISOString());
      const issuedAt = now();
      const existing = await this.list(shiftId);
      const seq = existing.reduce((max, item) => Math.max(max, item.seq), 0) + 1;
      const id = `SLIP-${compactTimestamp(issuedAt)}-${randomBytes(3).toString("hex")}`;
      const slip: DeskSlip = {
        schema: 1,
        id,
        seq,
        shift: review.shift,
        area: review.area,
        issuedAt,
        registry: ledger.registry.fingerprint,
        ...(ledger.registry.edition !== undefined ? { registryEdition: ledger.registry.edition } : {}),
        reviewFingerprint: createHash("sha256").update(JSON.stringify(review)).digest("hex"),
        ...(options.note !== undefined && options.note !== "" ? { note: options.note } : {}),
        desk: fullDeskReport(review),
      };
      await atomicJson(this.slipPath(id), slip);
      return slip;
    });
  }

  async list(shiftId?: string): Promise<SlipSummary[]> {
    await this.open();
    let names: string[];
    try {
      names = await readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const summaries: SlipSummary[] = [];
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const slip = JSON.parse(await readFile(join(this.directory, name), "utf8")) as DeskSlip;
      if (shiftId !== undefined && slip.shift !== shiftId) continue;
      summaries.push({
        id: slip.id,
        seq: slip.seq,
        shift: slip.shift,
        area: slip.area,
        issuedAt: slip.issuedAt,
        registry: slip.registry,
        ...(slip.registryEdition !== undefined ? { registryEdition: slip.registryEdition } : {}),
        total: slip.desk.total,
        componentCount: slip.desk.components.length,
        ...(slip.note !== undefined ? { note: slip.note } : {}),
      });
    }
    return summaries.sort((a, b) => a.seq - b.seq || (a.issuedAt < b.issuedAt ? -1 : 1));
  }

  async get(id: string): Promise<DeskSlip> {
    let raw: string;
    try {
      raw = await readFile(this.slipPath(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new RequestError(404, "slip_missing", "未找到已发出的交班单");
      }
      throw error;
    }
    const slip = JSON.parse(raw) as DeskSlip;
    if (slip.schema !== 1 || slip.id !== id) {
      throw new Error("交班单存档身份不匹配");
    }
    return slip;
  }
}

export async function issueDeskSlip(
  ledger: Ledger,
  shiftId: string,
  options: IssueSlipOptions = {},
): Promise<DeskSlip> {
  return new SlipStore(ledger.documents.archiveRoot).issue(ledger, shiftId, options);
}

export async function listDeskSlips(ledger: Ledger, shiftId?: string): Promise<SlipSummary[]> {
  return new SlipStore(ledger.documents.archiveRoot).list(shiftId);
}

export async function getDeskSlip(ledger: Ledger, id: string): Promise<DeskSlip> {
  return new SlipStore(ledger.documents.archiveRoot).get(id);
}

/** 交班单签发/查询的同义命名，便于按“交班报告”词汇调用。 */
export const issueDeskReport = issueDeskSlip;
export const listDeskReports = listDeskSlips;
export const getDeskReport = getDeskSlip;
export type DeskReportSlip = DeskSlip;
