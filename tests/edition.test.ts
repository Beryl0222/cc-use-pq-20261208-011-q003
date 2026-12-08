import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { evidenceService } from "../src/service/http.js";
import { Ledger } from "../src/ledger/receive.js";
import { verifyArchive } from "../src/ledger/verify.js";
import { Registry, diffRegistrations, readRegistry } from "../src/register/registry.js";
import { RegistryBook } from "../src/register/editions.js";
import { reviewShift } from "../src/shift/review.js";
import { getDeskSlip, issueDeskSlip, listDeskSlips } from "../src/shift/slips.js";
import { buildTimeline, reinterpretDocument, reinterpretShift } from "../src/shift/edition-review.js";
import { chunks, csv, fields, temporary } from "./support.js";

type RegistryData = Record<string, unknown>;

async function registryV1(): Promise<Registry> {
  return readRegistry("fixtures/registry.json");
}

async function registryDataV1(): Promise<RegistryData> {
  return JSON.parse(await readFile("fixtures/registry.json", "utf8")) as RegistryData;
}

/** 下一版登记：同一票号 day/T17 改派到新构件 A99，并声明版本与生效时间。 */
function registryV2Data(base: RegistryData): RegistryData {
  const data = structuredClone(base) as any;
  data.edition = "reg-v2";
  data.issuedAt = "2026-12-08T00:00:00.000Z";
  data.effectiveFrom = "2026-12-01T00:00:00.000Z";
  const day = data.shifts.find((shift: any) => shift.id === "day");
  if (!day.components.includes("A99")) day.components.push("A99");
  const registration = data.registrations.find((item: any) => item.shift === "day" && item.ticket === "T17");
  registration.component = "A99";
  return data as RegistryData;
}

async function postCsv(url: string, body: Buffer): Promise<Response> {
  return fetch(url, { method: "POST", headers: { "Content-Type": "text/csv" }, body });
}

test("登记对照能指出同一票号的新旧构件和依据条目", async () => {
  const v1 = await registryV1();
  const v2 = new Registry(registryV2Data(await registryDataV1()));
  assert.equal(v2.edition, "reg-v2");
  const changes = diffRegistrations(v1, v2);
  assert.deepEqual(changes.map(change => [change.key, change.kind, change.oldComponent, change.newComponent]), [
    ["day/T17", "changed", "A17", "A99"],
  ]);
  assert.equal(changes[0]!.oldRegistration?.component, "A17");
  assert.equal(changes[0]!.newRegistration?.component, "A99");
  assert.deepEqual(v1.registration("day", "T17"), { shift: "day", ticket: "T17", component: "A17" });
});

test("换版后旧档保留旧归属，已发交班单不改写，重释可见差异依据", async t => {
  const root = await temporary(t);
  const v1 = await registryV1();
  const ledger = new Ledger(v1, root);
  await ledger.initialize();
  const field = await readFile("fixtures/field.csv");
  const desk = await readFile("fixtures/desk.csv");
  await ledger.ingest("field", chunks(field));
  await ledger.ingest("desk", chunks(desk));

  const before = await reviewShift(ledger, "day");
  assert.deepEqual(before.complete, ["A17"]);

  const slip = await issueDeskSlip(ledger, "day", {
    now: () => "2026-12-01T09:00:00.000Z",
    note: "早班收尾已发出",
  });
  assert.match(slip.id, /^SLIP-\d{8}T\d{6}Z-[0-9a-f]{6}$/);
  assert.equal(slip.seq, 1);
  assert.equal(slip.issuedAt, "2026-12-01T09:00:00.000Z");
  assert.equal(slip.registry, v1.fingerprint);
  assert.equal(slip.desk.components.find(row => row.component === "A17")?.status, "complete");
  const slipOnDisk = await getDeskSlip(ledger, slip.id);
  const summaries = await listDeskSlips(ledger, "day");
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]!.id, slip.id);

  // 三个时刻必须可区分：发生时刻是 11-30 上午，接受时刻是实际归档时间（晚于交班窗口）。
  const timeline = await buildTimeline(ledger, "day");
  const lift = timeline.records.find(record => record.evidenceId === "E17-L")!;
  assert.equal(lift.observedAt, "2026-11-30T08:01:00.000Z");
  assert.ok(lift.acceptedAt > "2026-11-30T16:00:00.000Z");
  assert.equal(lift.component, "A17");
  assert.equal(lift.registry, v1.fingerprint);
  assert.equal(lift.late, true);
  assert.ok(lift.delayMs > 0);
  assert.ok(timeline.lateCount >= 1);

  // 收到换版：只新增版本，不重读、不改写旧档。
  const v2Data = registryV2Data(await registryDataV1());
  const v2 = await ledger.addRegistry(v2Data);
  assert.equal(v2.fingerprint, new Registry(v2Data).fingerprint);
  assert.equal(ledger.registry.edition, "reg-v2");
  assert.ok((await ledger.documents.list()).length === 2);

  const afterSwitch = await reviewShift(ledger, "day");
  assert.deepEqual(afterSwitch.complete, ["A17"]);
  assert.equal(afterSwitch.components.find(row => row.component === "A17")?.status, "complete");

  // 已交付旧单保留原裁定与旧登记指纹。
  assert.deepEqual(await getDeskSlip(ledger, slip.id), slipOnDisk);
  assert.equal((await getDeskSlip(ledger, slip.id)).registry, v1.fingerprint);

  // 用新登记重新解释旧文档：新旧归属与依据都可见。
  const fieldId = (await ledger.documents.list()).find(id => id.source === "field")!;
  const reinterpreted = await reinterpretDocument(ledger, fieldId, v2.fingerprint);
  const e17 = reinterpreted.rows.find(row => row.evidenceId === "E17-L")!;
  assert.equal(e17.oldComponent, "A17");
  assert.equal(e17.newComponent, "A99");
  assert.equal(e17.changed, true);
  assert.equal(e17.newDecision, "admitted");
  assert.equal(e17.basis.change?.kind, "changed");
  assert.equal(e17.basis.oldRegistration?.component, "A17");
  assert.equal(e17.basis.newRegistration?.component, "A99");
  assert.deepEqual(reinterpreted.registrationChanges.map(change => change.key), ["day/T17"]);
  assert.deepEqual(reinterpreted.attributionChanges.map(row => [row.evidenceId, row.oldComponent, row.newComponent]), [
    ["E17-L", "A17", "A99"],
    ["E17-O", "A17", "A99"],
  ]);
  const shiftReinterpreted = await reinterpretShift(ledger, "day", v2.fingerprint);
  assert.ok(shiftReinterpreted.attributionChanges.some(row => row.evidenceId === "E17-L" && row.newComponent === "A99"));

  // 对外查证仍按旧登记通过，索引指纹不变。
  const verified = await verifyArchive(ledger, fieldId);
  assert.equal(verified.verified, true);
  assert.equal(verified.registry, v1.fingerprint);

  // 换版后新到达的同类记录按新登记归属到 A99，且回执记下新登记指纹。
  const fresh = csv([fields(0, { id: "E-NEW-EDITION", note: "换版后材料" })]);
  const freshResult = await ledger.ingest("field", chunks(fresh));
  assert.equal(freshResult.manifest.registry, v2.fingerprint);
  const freshRows = await ledger.documents.page(freshResult.manifest, 0, 10);
  const freshAdmitted = freshRows.rows.find(row => row.kind === "admitted");
  assert.ok(freshAdmitted && freshAdmitted.kind === "admitted");
  if (freshAdmitted.kind !== "admitted") throw new Error("新记录应被接受");
  assert.equal(freshAdmitted.evidence.component, "A99");

  // 模拟重启：版本快照从归档找回，新版作为当前登记打开同一归档，旧档仍可查证、旧单仍在。
  const bookAgain = new RegistryBook(v2);
  assert.equal(await bookAgain.load(root), 2);
  assert.equal(bookAgain.has(v1.fingerprint), true);
  const restarted = new Ledger(v2, root, undefined, bookAgain);
  await restarted.initialize();
  const verifiedAgain = await verifyArchive(restarted, fieldId);
  assert.equal(verifiedAgain.verified, true);
  assert.equal(verifiedAgain.registry, v1.fingerprint);
  const restartedSlip = await getDeskSlip(restarted, slip.id);
  assert.equal(restartedSlip.desk.components.length, slip.desk.components.length);
  assert.equal(restartedSlip.desk.components.find(row => row.component === "A17")?.status, "complete");
  const restartedTimeline = await buildTimeline(restarted, "day");
  assert.ok(restartedTimeline.records.some(record => record.evidenceId === "E17-L"));
});

test("HTTP 接口覆盖登记换版、交班单签发、时间线与重释对照", async t => {
  const root = await temporary(t);
  const ledger = new Ledger(await registryV1(), root);
  await ledger.initialize();
  const service = evidenceService(ledger);
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  const port = (service.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  t.after(() => {
    service.closeAllConnections?.();
    return new Promise<void>(resolve => service.close(() => resolve()));
  });

  const field = await readFile("fixtures/field.csv");
  const desk = await readFile("fixtures/desk.csv");
  assert.equal((await postCsv(`${base}/imports/field`, field)).status, 201);
  assert.equal((await postCsv(`${base}/imports/desk`, desk)).status, 201);
  const fieldDigest = createHash("sha256").update(field).digest("hex");

  const issuedResponse = await fetch(`${base}/shifts/day/slips`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ note: "HTTP 签发" }),
  });
  assert.equal(issuedResponse.status, 201);
  const slip = await issuedResponse.json() as { id: string; registry: string };
  assert.match(slip.id, /^SLIP-/);

  const slipList = await (await fetch(`${base}/shifts/day/slips`)).json() as { slips: Array<{ id: string }> };
  assert.equal(slipList.slips.length, 1);
  const slipGot = await (await fetch(`${base}/slips/${slip.id}`)).json() as { id: string; desk: { components: Array<{ component: string; status: string }> } };
  assert.equal(slipGot.id, slip.id);
  assert.equal(slipGot.desk.components.find(row => row.component === "A17")?.status, "complete");
  assert.equal((await fetch(`${base}/slips/SLIP-MISSING`)).status, 404);

  const timeline = await (await fetch(`${base}/shifts/day/timeline`)).json() as {
    records: Array<{ evidenceId: string; observedAt: string; acceptedAt: string; late: boolean }>;
  };
  assert.ok(timeline.records.length >= 4);
  const e17 = timeline.records.find(record => record.evidenceId === "E17-L")!;
  assert.equal(e17.observedAt, "2026-11-30T08:01:00.000Z");
  assert.ok(e17.acceptedAt);
  assert.equal(e17.late, true);

  const rows = await (await fetch(`${base}/imports/field/${fieldDigest}/rows?limit=10`)).json() as {
    acceptance: { acceptedAt: string; registry: string };
  };
  assert.ok(rows.acceptance.acceptedAt);
  assert.equal(rows.acceptance.registry, (await registryV1()).fingerprint);

  const beforeRegs = await (await fetch(`${base}/registries`)).json() as { active: string; editions: unknown[] };
  assert.equal(beforeRegs.editions.length, 1);

  const v2Data = registryV2Data(await registryDataV1());
  const registerResponse = await fetch(`${base}/registries`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(v2Data),
  });
  assert.equal(registerResponse.status, 201);
  const registered = await registerResponse.json() as { active: string; registry: { fingerprint: string } };
  assert.equal(registered.active, registered.registry.fingerprint);

  const diff = await (await fetch(
    `${base}/registries/diff?from=${(await registryV1()).fingerprint}&to=${registered.registry.fingerprint}`,
  )).json() as { changes: Array<{ key: string }> };
  assert.deepEqual(diff.changes.map(change => change.key), ["day/T17"]);

  const detail = await (await fetch(`${base}/registries/${registered.registry.fingerprint}`)).json() as {
    fingerprint: string; edition: string; registrations: Array<{ shift: string; ticket: string; component: string }>;
  };
  assert.equal(detail.edition, "reg-v2");
  assert.equal(detail.registrations.find(item => item.shift === "day" && item.ticket === "T17")?.component, "A99");

  const reinterpreted = await (await fetch(
    `${base}/imports/field/${fieldDigest}/reinterpret?registry=${registered.registry.fingerprint}`,
  )).json() as {
    attributionChanges: Array<{ evidenceId: string; oldComponent: string; newComponent: string }>;
  };
  assert.deepEqual(reinterpreted.attributionChanges.map(row => [row.evidenceId, row.oldComponent, row.newComponent]), [
    ["E17-L", "A17", "A99"],
    ["E17-O", "A17", "A99"],
  ]);

  // 换版后旧单仍是旧裁定。
  const slipAfter = await (await fetch(`${base}/slips/${slip.id}`)).json() as {
    registry: string;
    desk: { components: Array<{ component: string; status: string }> };
  };
  assert.equal(slipAfter.registry, (await registryV1()).fingerprint);
  assert.equal(slipAfter.desk.components.find(row => row.component === "A17")?.status, "complete");

  // 非法登记换版被拒绝且不影响当前服务。
  const invalidV2 = registryV2Data(await registryDataV1()) as any;
  invalidV2.registrations[0].component = "NOT-A-COMPONENT";
  const bad = await fetch(`${base}/registries`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(invalidV2),
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json() as { code: string };
  assert.equal(badBody.code, "registry_invalid");
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.ready, true);
  const activeAfterBad = await (await fetch(`${base}/registries`)).json() as { active: string };
  assert.equal(activeAfterBad.active, registered.registry.fingerprint);
});

test("RegistryBook 按发生时刻选择当时有效的登记版本", async () => {
  const v1 = await registryV1();
  const v2 = new Registry(registryV2Data(await registryDataV1()));
  const book = new RegistryBook(v1);
  book.add(v2);
  // v2 生效起点为 2026-12-01；11-30 的记录仍由旧版解释。
  assert.equal(book.at("2026-11-30T08:01:00.000Z").fingerprint, v1.fingerprint);
  assert.equal(book.at("2026-12-08T08:01:00.000Z").fingerprint, v2.fingerprint);
  assert.equal(book.resolve("reg-v2")?.fingerprint, v2.fingerprint);
  assert.throws(() => book.requireRef("missing-edition"), /找不到登记版本/);
});
