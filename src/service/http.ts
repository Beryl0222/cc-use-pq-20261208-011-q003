import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { isId } from "../register/registry.js";
import { reviewShift } from "../shift/review.js";
import type { ComponentReview } from "../shift/review.js";
import { deskReport } from "../shift/desk.js";
import { getDeskSlip, issueDeskSlip, listDeskSlips } from "../shift/slips.js";
import {
  buildTimeline,
  compareRegistryEditions,
  reinterpretDocument,
  reinterpretShift,
} from "../shift/edition-review.js";
import { describeDocument, summarizeEntries } from "../ledger/audit.js";
import { verifyArchive } from "../ledger/verify.js";
import type { Span } from "../tabular/csv.js";

function send(response: ServerResponse, status: number, data: unknown): void {
  const body = JSON.stringify(data) + "\n";
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}

function safeInteger(value: string, min: number, max: number): number {
  const parsed = Number(value);
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(parsed) ||
      parsed < min || parsed > max) {
    throw new RequestError(400, "number_format", "索引或范围参数无效");
  }
  return parsed;
}

function queryKeys(url: URL, keys: string[]): void {
  for (const key of url.searchParams.keys()) {
    if (!keys.includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new RequestError(400, "query_fields", "存在重复或未识别的查询参数");
    }
  }
}

function spanParameter(url: URL): Span | undefined {
  const { searchParams } = url;
  const start = searchParams.get("start");
  const end = searchParams.get("end");
  if (start === null && end === null) return undefined;
  if (start === null || end === null) {
    throw new RequestError(400, "span_pair", "预期字节范围需要同时给出 start 和 end");
  }
  const from = safeInteger(start, 0, Number.MAX_SAFE_INTEGER);
  return { start: from, end: safeInteger(end, from + 1, Number.MAX_SAFE_INTEGER) };
}

async function readJsonBody(request: IncomingMessage, maxBytes = 1024 * 1024): Promise<unknown> {
  const length = request.headers["content-length"];
  if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new RequestError(413, "body_limit", "请求体超过允许容量");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > maxBytes) throw new RequestError(413, "body_limit", "请求体超过允许容量");
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim() === "") return {};
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new RequestError(400, "json_body", "请求体应为合法的 JSON 登记");
  }
}

function optionalNote(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const note = (body as { note?: unknown }).note;
  if (note === undefined) return undefined;
  if (typeof note !== "string" || note.length > 2000) {
    throw new RequestError(400, "note_value", "交班单备注应为不超过 2000 字的字符串");
  }
  return note;
}

function method(request: IncomingMessage, response: ServerResponse, expected: string): void {
  if (request.method === expected) return;
  response.setHeader("Allow", expected);
  throw new RequestError(405, "method", "请求方法不适用于此入口");
}

async function route(
  ledger: Ledger,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const target = request.url;
  if (!target?.startsWith("/") || target.startsWith("//")) {
    throw new RequestError(400, "request_target", "请求路径无效");
  }
  const url = new URL(target, "http://127.0.0.1");
  const parts = url.pathname.split("/").slice(1);
  const [resource, id, digest, detail, row] = parts;
  if (resource === "health" && parts.length === 1) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { ready: true });
    return;
  }

  if (resource === "registries" && parts.length === 1) {
    if (request.method === "POST") {
      queryKeys(url, []);
      const body = await readJsonBody(request);
      const registry = await ledger.addRegistry(body);
      send(response, 201, {
        active: ledger.registry.fingerprint,
        registry: registry.editionRef(),
        editions: ledger.registryBook.list(),
      });
      return;
    }
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { active: ledger.registry.fingerprint, editions: ledger.registryBook.list() });
    return;
  }

  if (!isId(id)) throw new RequestError(404, "route", "入口不存在");

  if (resource === "registries" && parts.length === 2 && id === "diff") {
    method(request, response, "GET");
    queryKeys(url, ["from", "to"]);
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if (from === null || to === null) {
      throw new RequestError(400, "registry_diff_params", "登记对照需要同时给出 from 与 to");
    }
    send(response, 200, compareRegistryEditions(ledger, from, to));
    return;
  }
  if (resource === "registries" && parts.length === 2) {
    method(request, response, "GET");
    queryKeys(url, []);
    const registry = ledger.registryBook.requireRef(id);
    send(response, 200, { fingerprint: registry.fingerprint, ...registry.document });
    return;
  }

  if (resource === "slips" && parts.length === 2) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await getDeskSlip(ledger, id));
    return;
  }

  if (resource === "reports" && parts.length === 2) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await getDeskSlip(ledger, id));
    return;
  }

  if (resource === "shifts" && parts.length === 3 && digest === "desk") {
    if (request.method === "POST") {
      queryKeys(url, []);
      const note = optionalNote(await readJsonBody(request));
      const slip = await issueDeskSlip(ledger, id, note !== undefined ? { note } : {});
      send(response, 201, slip);
      return;
    }
    method(request, response, "GET");
    queryKeys(url, ["contains", "status", "after", "limit"]);
    const status = url.searchParams.get("status");
    const contains = url.searchParams.get("contains") ?? undefined;
    if (status !== null && !["complete", "incomplete", "blocked"].includes(status)) {
      throw new RequestError(400, "desk_status", "未知的复核状态");
    }
    if (contains !== undefined && !isId(contains)) {
      throw new RequestError(400, "desk_filter", "构件筛选值无效");
    }
    const after = url.searchParams.get("after") ?? undefined;
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    send(response, 200, deskReport(await reviewShift(ledger,id), {
      status: status as ComponentReview["status"] | undefined ?? undefined,
      contains, after, limit,
    }));
    return;
  }
  if (resource === "shifts" && parts.length === 3 && digest === "slips") {
    if (request.method === "POST") {
      queryKeys(url, []);
      const note = optionalNote(await readJsonBody(request));
      const slip = await issueDeskSlip(ledger, id, note !== undefined ? { note } : {});
      send(response, 201, slip);
      return;
    }
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { shift: id, slips: await listDeskSlips(ledger, id) });
    return;
  }
  if (resource === "shifts" && parts.length === 3 && digest === "reports") {
    if (request.method === "POST") {
      queryKeys(url, []);
      const note = optionalNote(await readJsonBody(request));
      const slip = await issueDeskSlip(ledger, id, note !== undefined ? { note } : {});
      send(response, 201, slip);
      return;
    }
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { shift: id, reports: await listDeskSlips(ledger, id) });
    return;
  }
  if (resource === "shifts" && parts.length === 3 && digest === "finalize" && request.method === "POST") {
    queryKeys(url, []);
    const note = optionalNote(await readJsonBody(request));
    const slip = await issueDeskSlip(ledger, id, note !== undefined ? { note } : {});
    send(response, 201, slip);
    return;
  }
  if (resource === "shifts" && parts.length === 3 && (digest === "timeline" || digest === "records")) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await buildTimeline(ledger, id));
    return;
  }
  if (resource === "shifts" && parts.length === 3 && digest === "reinterpret") {
    method(request, response, "GET");
    queryKeys(url, ["registry"]);
    const target = url.searchParams.get("registry") ?? undefined;
    send(response, 200, await reinterpretShift(ledger, id, target));
    return;
  }
  if (resource === "shifts" && parts.length === 4 && digest === "slips" && detail) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await getDeskSlip(ledger, detail));
    return;
  }
  if (resource === "shifts" && parts.length === 4 && digest === "desk" && detail === "issues") {
    if (request.method === "POST") {
      queryKeys(url, []);
      const note = optionalNote(await readJsonBody(request));
      const slip = await issueDeskSlip(ledger, id, note !== undefined ? { note } : {});
      send(response, 201, slip);
      return;
    }
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, { shift: id, slips: await listDeskSlips(ledger, id) });
    return;
  }
  if (resource === "shifts" && parts.length === 2) {
    method(request, response, "GET");
    queryKeys(url, []);
    send(response, 200, await reviewShift(ledger, id));
    return;
  }

  if (resource !== "imports") throw new RequestError(404, "route", "入口不存在");
  if (parts.length === 2) {
    method(request, response, "POST");
    queryKeys(url, []);
    const media = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
    if (media !== "text/csv" || request.headers["content-encoding"]) {
      throw new RequestError(415, "media_type", "请上传未压缩的 text/csv");
    }
    const length = request.headers["content-length"];
    if (length !== undefined && Number(length) > ledger.limits.uploadBytes) {
      throw new RequestError(413, "upload_limit", "材料包超过接收字节上限");
    }
    const intake = await ledger.ingest(id, request.iterator({ destroyOnReturn: false }));
    send(response, intake.replay ? 200 : 201, intake);
    return;
  }

  method(request, response, "GET");
  const document = { source: id, digest: digest ?? "" };
  if (parts.length === 3) {
    queryKeys(url, []);
    send(response, 200, await ledger.documents.manifest(document));
    return;
  }
  if (parts.length === 4 && detail === "audit") {
    queryKeys(url, []);
    send(response, 200, await describeDocument(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "verify") {
    queryKeys(url, []);
    send(response, 200, await verifyArchive(ledger, document));
    return;
  }
  if (parts.length === 4 && detail === "reinterpret") {
    queryKeys(url, ["registry"]);
    const target = url.searchParams.get("registry") ?? undefined;
    send(response, 200, await reinterpretDocument(ledger, document, target));
    return;
  }
  if (parts.length === 4 && detail === "rows") {
    queryKeys(url, ["after", "limit"]);
    const after = safeInteger(url.searchParams.get("after") ?? "0", 0, Number.MAX_SAFE_INTEGER);
    const limit = safeInteger(url.searchParams.get("limit") ?? "20", 1, 100);
    const manifest = await ledger.documents.manifest(document);
    const page = await ledger.documents.page(document, after, limit);
    send(response, 200, {
      ...page,
      decisionCounts: summarizeEntries(page.rows),
      acceptance: {
        acceptedAt: manifest.acceptedAt,
        registry: manifest.registry,
        ...(manifest.registryEdition !== undefined ? { registryEdition: manifest.registryEdition } : {}),
      },
    });
    return;
  }
  if (parts.length === 5 && detail === "raw" && row) {
    queryKeys(url, ["start", "end"]);
    const index = safeInteger(row, 1, Number.MAX_SAFE_INTEGER);
    const { span, bytes } = await ledger.documents.original(document, index, spanParameter(url));
    response.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": bytes.length,
      "X-Record-Start": span.start,
      "X-Record-End": span.end,
      "Cache-Control": "no-store",
    });
    response.end(bytes);
    return;
  }
  throw new RequestError(404, "route", "入口不存在");
}

export function evidenceService(
  ledger: Ledger,
  onError: (error: unknown) => void = error => console.error("交班服务异常", error),
): Server {
  const server = createServer({
    requestTimeout: 120_000,
    keepAliveTimeout: 3_000,
    maxHeaderSize: 8 * 1024,
  }, (request, response) => {
    void route(ledger, request, response).catch(error => {
      if (!(error instanceof RequestError)) onError(error);
      if (!request.complete) request.resume();
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      if (!request.complete) response.setHeader("Connection", "close");
      if (error instanceof RequestError) {
        send(response, error.status, { code: error.code, message: error.message });
      } else {
        send(response, 500, { code: "internal", message: "档案服务暂时无法处理请求" });
      }
    });
  });
  server.headersTimeout = 15_000;
  server.maxRequestsPerSocket = 200;
  return server;
}
