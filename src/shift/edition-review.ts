import { RequestError } from "../ledger/contracts.js";
import type { DocumentId } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { interpret } from "../register/intake.js";
import type { Admitted, RejectionCode, Reference } from "../register/intake.js";
import { diffRegistrations, ticketKey } from "../register/registry.js";
import type { Registration, RegistrationChange, RegistryEdition, Stage } from "../register/registry.js";
import type { CsvRecord } from "../tabular/csv.js";

export interface TimelineRecord {
  index: number;
  evidenceId: string;
  shift: string;
  ticket: string;
  stage: Stage;
  actor: string;
  /** 纪录自身的发生时刻（CSV observed_at）。 */
  observedAt: string;
  /** 归档索引中冻结的构件归属——接收时按当时登记解释的结果。 */
  component: string;
  finding: "clear" | "hold";
  /** 材料包被服务接受的时刻（回执 manifest.acceptedAt）；迟到件与发生时刻可相差一天。 */
  acceptedAt: string;
  /** 接受该条材料时绑定的登记版本指纹。 */
  registry: string;
  registryEdition?: string;
  acceptedEdition?: RegistryEdition;
  /** 按 observedAt 经版本簿选出的“当时有效登记”。 */
  effectiveEdition?: RegistryEdition;
  /** 当时有效登记对同一（交班、票号）给出的构件。 */
  effectiveComponent?: string;
  /** 冻结归属与按发生时刻选中的登记归属是否一致。 */
  attributionConsistent: boolean;
  /** 包件在交班窗口结束之后才被接受。 */
  late: boolean;
  /** acceptedAt - observedAt 毫秒数。 */
  delayMs: number;
  original: Reference;
}

export interface ShiftTimeline {
  shift: string;
  area: string;
  start: string;
  end: string;
  records: TimelineRecord[];
  lateCount: number;
}

/**
 * 把同一段流里交叉出现的各班记录按交班归拢，并并排呈现三个时刻/身份：
 * 纪录发生时刻、被接受的登记（回执时间+版本）、以及（由 slips 模块保存的）已发出交班单。
 */
export async function buildTimeline(ledger: Ledger, shiftId: string): Promise<ShiftTimeline> {
  const shift = ledger.registry.shift(shiftId);
  if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
  const records: TimelineRecord[] = [];
  const catalog = await ledger.documents.list();
  for (const id of catalog) {
    const manifest = await ledger.documents.manifest(id);
    for await (const row of ledger.documents.rows(id)) {
      if (row.kind !== "admitted" || row.evidence.shift !== shiftId) continue;
      const evidence = row.evidence;
      const reference: Reference = { ...id, index: row.index, span: row.span };
      const observedMs = Date.parse(evidence.observedAt);
      const acceptedMs = Date.parse(manifest.acceptedAt);
      const delayMs = Number.isFinite(observedMs) && Number.isFinite(acceptedMs)
        ? acceptedMs - observedMs : 0;
      const effective = ledger.registryBook.at(evidence.observedAt);
      const effectiveRegistration = effective.registration(evidence.shift, evidence.ticket);
      const effectiveComponent = effectiveRegistration?.component;
      records.push({
        index: row.index,
        evidenceId: evidence.id,
        shift: evidence.shift,
        ticket: evidence.ticket,
        stage: evidence.stage,
        actor: evidence.actor,
        observedAt: evidence.observedAt,
        component: evidence.component,
        finding: evidence.finding,
        acceptedAt: manifest.acceptedAt,
        registry: manifest.registry,
        ...(manifest.registryEdition !== undefined ? { registryEdition: manifest.registryEdition } : {}),
        acceptedEdition: ledger.registryBook.get(manifest.registry)?.editionRef() ??
          { fingerprint: manifest.registry, ...(manifest.registryEdition ? { edition: manifest.registryEdition } : {}) },
        effectiveEdition: effective.editionRef(),
        ...(effectiveComponent !== undefined ? { effectiveComponent } : {}),
        attributionConsistent: effectiveComponent === undefined || effectiveComponent === evidence.component,
        late: manifest.acceptedAt > shift.end,
        delayMs,
        original: reference,
      });
    }
  }
  records.sort((a, b) => a.observedAt < b.observedAt ? -1 : a.observedAt > b.observedAt ? 1 :
    a.evidenceId < b.evidenceId ? -1 : 1);
  return {
    shift: shift.id,
    area: shift.area,
    start: shift.start,
    end: shift.end,
    records,
    lateCount: records.filter(record => record.late).length,
  };
}

export type NewDecision = "admitted" | RejectionCode | "source_missing";

export interface AttributionBasis {
  oldRegistration?: Registration;
  newRegistration?: Registration;
  change?: RegistrationChange;
}

export interface AttributionRow {
  index: number;
  evidenceId: string;
  shift: string;
  ticket: string;
  stage: Stage;
  observedAt: string;
  /** 旧登记（档案回执绑定版本）下的归属，即索引中冻结的 component。 */
  oldComponent: string;
  /** 用指定的新登记重新查得的归属；新登记已无此票号时为 undefined。 */
  newComponent?: string;
  changed: boolean;
  oldDecision: "admitted";
  newDecision: NewDecision;
  /** 造成差别的依据：新旧登记条目与登记级变更。 */
  basis: AttributionBasis;
  reference: Reference;
}

export interface Reinterpretation {
  scope: "document";
  document: DocumentId;
  oldRegistry: RegistryEdition;
  newRegistry: RegistryEdition;
  registrationChanges: RegistrationChange[];
  rows: AttributionRow[];
  attributionChanges: AttributionRow[];
}

function syntheticRecord(row: Admitted): CsvRecord {
  const evidence = row.evidence;
  return {
    kind: "record",
    index: row.index,
    span: row.span,
    fields: [
      evidence.id, evidence.shift, evidence.ticket, evidence.stage, evidence.actor,
      evidence.role, evidence.observedAt, evidence.finding, evidence.note,
    ],
  };
}

/** 用目标登记重新解释一份已归档文档；只读索引与登记，不重读原始字节。 */
export async function reinterpretDocument(
  ledger: Ledger,
  id: DocumentId,
  targetRef?: string,
): Promise<Reinterpretation> {
  const manifest = await ledger.documents.manifest(id);
  const oldRegistry = ledger.registryBook.require(manifest.registry);
  const newRegistry = targetRef !== undefined
    ? ledger.registryBook.requireRef(targetRef)
    : ledger.registry;
  const registrationChanges = diffRegistrations(oldRegistry, newRegistry);
  const changeByKey = new Map(registrationChanges.map(change => [change.key, change]));
  const newSource = newRegistry.source(id.source);
  const rows: AttributionRow[] = [];
  for await (const row of ledger.documents.rows(id)) {
    if (row.kind !== "admitted") continue;
    const evidence = row.evidence;
    const key = ticketKey(evidence.shift, evidence.ticket);
    const oldRegistration = oldRegistry.registration(evidence.shift, evidence.ticket);
    const newRegistration = newRegistry.registration(evidence.shift, evidence.ticket);
    const oldComponent = evidence.component;
    const newComponent = newRegistration?.component;
    let newDecision: NewDecision;
    if (!newSource) {
      newDecision = "source_missing";
    } else {
      const result = interpret(syntheticRecord(row), newSource, newRegistry);
      newDecision = result.kind === "admitted" ? "admitted" : result.code;
    }
    rows.push({
      index: row.index,
      evidenceId: evidence.id,
      shift: evidence.shift,
      ticket: evidence.ticket,
      stage: evidence.stage,
      observedAt: evidence.observedAt,
      oldComponent,
      ...(newComponent !== undefined ? { newComponent } : {}),
      changed: newComponent !== undefined && newComponent !== oldComponent,
      oldDecision: "admitted",
      newDecision,
      basis: {
        ...(oldRegistration ? { oldRegistration: { ...oldRegistration } } : {}),
        ...(newRegistration ? { newRegistration: { ...newRegistration } } : {}),
        ...(changeByKey.get(key) ? { change: changeByKey.get(key) } : {}),
      },
      reference: { ...id, index: row.index, span: row.span },
    });
  }
  return {
    scope: "document",
    document: { source: id.source, digest: id.digest },
    oldRegistry: oldRegistry.editionRef(),
    newRegistry: newRegistry.editionRef(),
    registrationChanges,
    rows,
    attributionChanges: rows.filter(item => item.changed),
  };
}

export interface ShiftReinterpretation {
  scope: "shift";
  shift: string;
  targetRegistry: RegistryEdition;
  documents: Array<{
    document: DocumentId;
    oldRegistry: RegistryEdition;
    registrationChanges: RegistrationChange[];
    rows: AttributionRow[];
  }>;
  rows: AttributionRow[];
  attributionChanges: AttributionRow[];
  registrationChanges: RegistrationChange[];
}

/** 跨同一交班的全部归档文档做新旧归属对照；不同文档可能绑定不同旧版登记。 */
export async function reinterpretShift(
  ledger: Ledger,
  shiftId: string,
  targetRef?: string,
): Promise<ShiftReinterpretation> {
  if (!ledger.registry.shift(shiftId)) {
    throw new RequestError(404, "shift_missing", "交班范围未登记");
  }
  const targetRegistry = targetRef !== undefined
    ? ledger.registryBook.requireRef(targetRef)
    : ledger.registry;
  const documents: ShiftReinterpretation["documents"] = [];
  const rows: AttributionRow[] = [];
  const changeKeys = new Set<string>();
  const registrationChanges: RegistrationChange[] = [];
  const catalog = await ledger.documents.list();
  for (const id of catalog) {
    const interpretation = await reinterpretDocument(ledger, id, targetRegistry.fingerprint);
    const shiftRows = interpretation.rows.filter(row => row.shift === shiftId);
    if (shiftRows.length === 0) continue;
    documents.push({
      document: interpretation.document,
      oldRegistry: interpretation.oldRegistry,
      registrationChanges: interpretation.registrationChanges,
      rows: shiftRows,
    });
    rows.push(...shiftRows);
    for (const change of interpretation.registrationChanges) {
      const dedupeKey = `${interpretation.oldRegistry.fingerprint}->${targetRegistry.fingerprint}:${change.key}:${change.kind}`;
      if (!changeKeys.has(dedupeKey)) {
        changeKeys.add(dedupeKey);
        registrationChanges.push(change);
      }
    }
  }
  rows.sort((a, b) => a.observedAt < b.observedAt ? -1 : a.observedAt > b.observedAt ? 1 : 0);
  return {
    scope: "shift",
    shift: shiftId,
    targetRegistry: targetRegistry.editionRef(),
    documents,
    rows,
    attributionChanges: rows.filter(row => row.changed),
    registrationChanges,
  };
}

/** 登记级别的两版对照，供 /registries/diff 使用。 */
export function compareRegistryEditions(
  ledger: Ledger,
  fromRef: string,
  toRef: string,
): { from: RegistryEdition; to: RegistryEdition; changes: RegistrationChange[] } {
  const from = ledger.registryBook.requireRef(fromRef);
  const to = ledger.registryBook.requireRef(toRef);
  return { from: from.editionRef(), to: to.editionRef(), changes: diffRegistrations(from, to) };
}
