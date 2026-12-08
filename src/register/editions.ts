import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RequestError } from "../ledger/contracts.js";
import { isDigest } from "../ledger/contracts.js";
import { Registry } from "./registry.js";
import type { RegistryEdition } from "./registry.js";

/**
 * 同一归档里并存的登记版本集合。
 *
 * 旧档在接收时已把归属冻结进索引行，并在回执上记下当时的登记指纹；
 * 换版只新增一个版本，不修改、不替换旧版本。复核旧档时按回执指纹
 * 取回对应版本，因此收到新登记无需重读整批已归档原件。
 */
export class RegistryBook {
  private readonly editions = new Map<string, Registry>();
  active: Registry;

  constructor(active: Registry) {
    this.active = active;
    this.editions.set(active.fingerprint, active);
  }

  add(registry: Registry): Registry {
    this.editions.set(registry.fingerprint, registry);
    return registry;
  }

  setActive(registry: Registry): Registry {
    this.add(registry);
    this.active = registry;
    return registry;
  }

  has(fingerprint: string): boolean {
    return this.editions.has(fingerprint);
  }

  get(fingerprint: string): Registry | undefined {
    return this.editions.get(fingerprint);
  }

  /** 按回执指纹取旧登记；缺失时给出可操作的错误，而不是悄悄用新登记解释旧档。 */
  require(fingerprint: string): Registry {
    const registry = this.editions.get(fingerprint);
    if (!registry) {
      throw new RequestError(
        422,
        "registry_edition_missing",
        "归档回执绑定的登记版本不在当前登记簿中，请提供对应旧登记文件后再查证",
      );
    }
    return registry;
  }

  /** 指纹或版本号都可以用来指定一版登记。 */
  resolve(ref: string): Registry | undefined {
    if (isDigest(ref)) return this.editions.get(ref);
    for (const registry of this.editions.values()) {
      if (registry.edition === ref) return registry;
    }
    return undefined;
  }

  requireRef(ref: string): Registry {
    const registry = this.resolve(ref);
    if (!registry) {
      throw new RequestError(404, "registry_edition_missing", `找不到登记版本：${ref}`);
    }
    return registry;
  }

  list(): RegistryEdition[] {
    return [...this.editions.values()]
      .map(registry => registry.editionRef())
      .sort((a, b) => {
        const left = a.issuedAt ?? a.edition ?? a.fingerprint;
        const right = b.issuedAt ?? b.edition ?? b.fingerprint;
        if (left !== right) return left < right ? -1 : 1;
        return a.fingerprint < b.fingerprint ? -1 : a.fingerprint > b.fingerprint ? 1 : 0;
      });
  }

  /**
   * 按记录发生时刻选择当时有效的登记版本：声明了生效区间的版本中，
   * 取覆盖该时刻且生效起点最晚的一版；都没有声明区间时回落到当前登记。
   */
  at(timestamp: string): Registry {
    let chosen: Registry | undefined;
    for (const registry of this.editions.values()) {
      const from = registry.effectiveFrom ?? "";
      const to = registry.effectiveTo ?? "9999";
      if (from <= timestamp && timestamp < to) {
        if (!chosen || (registry.effectiveFrom ?? "") > (chosen.effectiveFrom ?? "")) {
          chosen = registry;
        }
      }
    }
    return chosen ?? this.active;
  }

  /** 把所有已知登记版本的完整内容快照进归档目录的 registries/ 子目录。 */
  async save(root: string): Promise<void> {
    const directory = join(root, "registries");
    await mkdir(directory, { recursive: true });
    for (const registry of this.editions.values()) {
      const target = join(directory, `${registry.fingerprint}.json`);
      const temporary = join(directory, `.${registry.fingerprint}.${process.pid}.tmp`);
      await writeFile(temporary, JSON.stringify(registry.document, null, 2) + "\n", { mode: 0o600 });
      await rename(temporary, target);
    }
  }

  /** 启动时找回此前随归档保存的登记版本快照。 */
  async load(root: string): Promise<number> {
    const directory = join(root, "registries");
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    let loaded = 0;
    for (const name of entries) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const raw = await readFile(join(directory, name), "utf8");
      const registry = new Registry(JSON.parse(raw) as unknown);
      this.add(registry);
      loaded++;
    }
    return loaded;
  }
}
