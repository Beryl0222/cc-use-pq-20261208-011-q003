import { createHash } from "node:crypto";
import { open } from "node:fs/promises";

export const STAGES = ["lift", "observe", "align", "weld"] as const;
export type Stage = typeof STAGES[number];

export const STAGE_ROLE = {
  lift: "recorder",
  observe: "observer",
  align: "inspector",
  weld: "reviewer",
} as const satisfies Record<Stage, string>;

export type Role = typeof STAGE_ROLE[Stage];
const ROLES: readonly string[] = Object.values(STAGE_ROLE);

export interface Shift {
  id: string;
  area: string;
  start: string;
  end: string;
  components: string[];
}

export interface Registration {
  shift: string;
  ticket: string;
  component: string;
}

export interface Permission {
  actor: string;
  role: Role;
  area: string;
  start: string;
  end: string;
}

export interface Source {
  id: string;
  stages: Stage[];
  areas: string[];
}

/** 登记换版的身份与生效时间。所有字段可选，旧登记文件无需改动即可读取。 */
export interface RegistryEdition {
  fingerprint: string;
  edition?: string;
  issuedAt?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
}

export const EDITION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface RegistrationChange {
  key: string;
  shift: string;
  ticket: string;
  kind: "added" | "removed" | "changed";
  oldComponent?: string;
  newComponent?: string;
  oldRegistration?: Registration;
  newRegistration?: Registration;
}

export function ticketKey(shift: string, ticket: string): string {
  return `${shift}/${ticket}`;
}

/** 比较两版登记中同一（交班、票号）键的构件归属，给出造成归属差别的原始条目。 */
export function diffRegistrations(oldRegistry: Registry, newRegistry: Registry): RegistrationChange[] {
  const oldMap = new Map(oldRegistry.listRegistrations().map(item => [ticketKey(item.shift, item.ticket), item]));
  const newMap = new Map(newRegistry.listRegistrations().map(item => [ticketKey(item.shift, item.ticket), item]));
  const keys = new Set<string>([...oldMap.keys(), ...newMap.keys()]);
  const changes: RegistrationChange[] = [];
  for (const key of [...keys].sort()) {
    const oldRegistration = oldMap.get(key);
    const newRegistration = newMap.get(key);
    if (oldRegistration && newRegistration) {
      if (oldRegistration.component !== newRegistration.component) {
        changes.push({
          key, shift: oldRegistration.shift, ticket: oldRegistration.ticket, kind: "changed",
          oldComponent: oldRegistration.component, newComponent: newRegistration.component,
          oldRegistration: { ...oldRegistration }, newRegistration: { ...newRegistration },
        });
      }
    } else if (newRegistration) {
      changes.push({
        key, shift: newRegistration.shift, ticket: newRegistration.ticket, kind: "added",
        newComponent: newRegistration.component, newRegistration: { ...newRegistration },
      });
    } else if (oldRegistration) {
      changes.push({
        key, shift: oldRegistration.shift, ticket: oldRegistration.ticket, kind: "removed",
        oldComponent: oldRegistration.component, oldRegistration: { ...oldRegistration },
      });
    }
  }
  return changes;
}

export function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
}

export function isTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
}

export function inWindow(timestamp: string, window: {start: string; end: string}): boolean {
  return window.start <= timestamp && timestamp < window.end;
}

export function isStage(value: string): value is Stage {
  return (STAGES as readonly string[]).includes(value);
}

type Data = Record<string, unknown>;

function object(value: unknown, context: string): Data {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`登记 ${context} 应为对象`);
  }
  return value as Data;
}

function id(value: unknown, context: string): string {
  if (!isId(value)) throw new Error(`登记 ${context} 的编号无效`);
  return value;
}

function list(value: unknown, context: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`登记 ${context} 应为数组`);
  return value as unknown[];
}

function unique<T>(values: T[], context: string): T[] {
  if (new Set(values).size !== values.length) throw new Error(`登记 ${context} 有重复项`);
  return values;
}

function ids(value: unknown, context: string): string[] {
  return unique(list(value, context).map(item => id(item, context)), context);
}

function timeWindow(row: Data, context: string): {start: string; end: string} {
  const { start, end } = row;
  if (!isTimestamp(start) || !isTimestamp(end) || start >= end) {
    throw new Error(`登记 ${context} 的有效时间范围无效`);
  }
  return { start, end };
}

function put<T>(map: Map<string, T>, key: string, value: T, context: string): void {
  if (map.has(key)) throw new Error(`登记 ${context} 重复：${key}`);
  map.set(key, value);
}

export class Registry {
  readonly fingerprint: string;
  /** 登记文件的原始结构化内容，用于把整版登记快照存入归档。 */
  readonly document: Data;
  readonly edition?: string;
  /** 该登记版本被接受/发布的时刻（登记时间）。 */
  readonly issuedAt?: string;
  /** 该版本按记录发生时刻生效的起止（含起、不含止）；缺省表示不按发生时刻分版。 */
  readonly effectiveFrom?: string;
  readonly effectiveTo?: string;
  private readonly shifts = new Map<string, Shift>();
  private readonly registrations = new Map<string, Registration>();
  private readonly permissions = new Map<string, Permission[]>();
  private readonly sources = new Map<string, Source>();

  constructor(input: unknown) {
    const data = object(input, "文件");
    this.document = data;
    this.fingerprint = createHash("sha256").update(JSON.stringify(data)).digest("hex");
    if (data.edition !== undefined) {
      if (typeof data.edition !== "string" || !EDITION_PATTERN.test(data.edition)) {
        throw new Error("登记版本号无效");
      }
      this.edition = data.edition;
    }
    if (data.issuedAt !== undefined) {
      if (!isTimestamp(data.issuedAt)) throw new Error("登记发布时间无效");
      this.issuedAt = data.issuedAt;
    }
    if (data.effectiveFrom !== undefined) {
      if (!isTimestamp(data.effectiveFrom)) throw new Error("登记生效开始时间无效");
      this.effectiveFrom = data.effectiveFrom;
    }
    if (data.effectiveTo !== undefined) {
      if (!isTimestamp(data.effectiveTo)) throw new Error("登记生效结束时间无效");
      this.effectiveTo = data.effectiveTo;
    }
    if (this.effectiveFrom && this.effectiveTo && this.effectiveFrom >= this.effectiveTo) {
      throw new Error("登记生效时间范围无效");
    }
    for (const item of list(data.shifts, "交班")) {
      const row = object(item, "交班");
      const shift: Shift = {
        id: id(row.id, "交班"),
        area: id(row.area, "作业段"),
        ...timeWindow(row, "交班"),
        components: ids(row.components, "构件"),
      };
      if (!shift.components.length) throw new Error("交班需要至少一个登记构件");
      put(this.shifts, shift.id, shift, "交班");
    }
    for (const item of list(data.registrations, "作业票")) {
      const row = object(item, "作业票");
      const registration: Registration = {
        shift: id(row.shift, "作业票交班"),
        ticket: id(row.ticket, "作业票"),
        component: id(row.component, "作业票构件"),
      };
      if (!this.shifts.get(registration.shift)?.components.includes(registration.component)) {
        throw new Error("作业票构件必须属于登记的交班范围");
      }
      const key = ticketKey(registration.shift, registration.ticket);
      put(this.registrations, key, registration, "作业票");
    }
    const areas = new Set([...this.shifts.values()].map(shift => shift.area));
    for (const item of list(data.permissions, "许可")) {
      const row = object(item, "许可");
      if (typeof row.role !== "string" || !ROLES.includes(row.role)) {
        throw new Error("登记角色无效");
      }
      const permission: Permission = {
        actor: id(row.actor, "人员"),
        role: row.role as Role,
        area: id(row.area, "许可作业段"),
        ...timeWindow(row, "许可"),
      };
      if (!areas.has(permission.area)) throw new Error("许可作业段未登记");
      const key = this.permissionKey(permission.actor, permission.role, permission.area);
      const windows = this.permissions.get(key) ?? [];
      if (windows.some(previous =>
        permission.start < previous.end && previous.start < permission.end)) {
        throw new Error("同一人员、角色及作业段的许可时段重叠");
      }
      windows.push(permission);
      this.permissions.set(key, windows);
    }
    for (const item of list(data.sources, "来源")) {
      const row = object(item, "来源");
      const stages: Stage[] = [];
      for (const stage of list(row.stages, "来源工序")) {
        if (typeof stage !== "string" || !isStage(stage)) throw new Error("来源工序无效");
        stages.push(stage);
      }
      const source: Source = {
        id: id(row.id, "来源"),
        stages: unique(stages, "来源工序"),
        areas: ids(row.areas, "来源作业段"),
      };
      if (!source.stages.length || !source.areas.length || source.areas.some(area => !areas.has(area))) {
        throw new Error("来源需有工序和已登记的作业段");
      }
      put(this.sources, source.id, source, "来源");
    }
  }

  shift(id: string): Shift | undefined {
    return this.shifts.get(id);
  }

  source(id: string): Source | undefined {
    return this.sources.get(id);
  }

  registration(shift: string, ticket: string): Registration | undefined {
    return this.registrations.get(ticketKey(shift, ticket));
  }

  listRegistrations(): Registration[] {
    return [...this.registrations.values()].map(item => ({ ...item }));
  }

  editionRef(): RegistryEdition {
    return {
      fingerprint: this.fingerprint,
      ...(this.edition !== undefined ? { edition: this.edition } : {}),
      ...(this.issuedAt !== undefined ? { issuedAt: this.issuedAt } : {}),
      ...(this.effectiveFrom !== undefined ? { effectiveFrom: this.effectiveFrom } : {}),
      ...(this.effectiveTo !== undefined ? { effectiveTo: this.effectiveTo } : {}),
    };
  }

  permits(actor: string, role: Role, area: string, timestamp: string): boolean {
    const windows = this.permissions.get(this.permissionKey(actor, role, area)) ?? [];
    return windows.some(window => inWindow(timestamp, window));
  }

  private permissionKey(actor: string, role: Role, area: string): string {
    return `${actor}/${role}/${area}`;
  }
}

export async function readRegistry(path: string): Promise<Registry> {
  const limit = 1024 * 1024;
  const file = await open(path, "r");
  try {
    const data = Buffer.allocUnsafe(limit + 1);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await file.read(data, size, data.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size > limit) throw new Error("登记文件超过 1 MiB");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return new Registry(JSON.parse(decoder.decode(data.subarray(0, size))));
  } finally {
    await file.close();
  }
}
