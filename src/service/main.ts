import { once } from "node:events";
import { parseArgs } from "node:util";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { Ledger } from "../ledger/receive.js";
import { readRegistry } from "../register/registry.js";
import { RegistryBook } from "../register/editions.js";
import { evidenceService } from "./http.js";

async function loadRegistryDirectory(directory: string, book: RegistryBook): Promise<number> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  let loaded = 0;
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const registry = await readRegistry(join(directory, name));
    book.add(registry);
    loaded++;
  }
  return loaded;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      registry: { type: "string", default: "fixtures/registry.json" },
      "registry-dir": { type: "string" },
      archive: { type: "string", default: "archive" },
      port: { type: "string", default: "4170" },
    },
  });
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("端口应为 0 至 65535 的整数");
  }
  const registry = await readRegistry(values.registry);
  const book = new RegistryBook(registry);
  // 归档中此前随换版保存的登记快照先找回，旧档才能按旧登记查证。
  await book.load(values.archive);
  if (values["registry-dir"]) {
    await loadRegistryDirectory(values["registry-dir"], book);
  }
  book.setActive(registry);
  const ledger = new Ledger(registry, values.archive, undefined, book);
  await ledger.initialize();
  // 把当前登记版本也快照进归档，保证后续重启无需保留登记文件原件。
  await book.save(values.archive);

  const server = evidenceService(ledger);
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法读取服务监听地址");
  console.log(`材料复核服务运行于 http://127.0.0.1:${address.port}`);
  console.log(`当前登记 ${registry.edition ?? registry.fingerprint.slice(0, 12)}，登记簿共 ${book.list().length} 版`);

  const stop = () => { server.close(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
