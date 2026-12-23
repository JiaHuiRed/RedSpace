import { afterEach, describe, expect } from "bun:test"
import path from "path"
import { Effect, Schema } from "effect"
import { OpenApi } from "effect/http-api"
import { Flag } from "@redcode-ai/core/flag/flag"
import { Server } from "../../src/server/server"
import { SessionID } from "../../src/session/schema"
import { PublicApi } from "../../src/server/routes/instance/httpapi/public"
import {
  FilePaths,
  FileQuery,
  FindFileQuery,
  FindTextQuery,
} from "../../src/server/routes/instance/httpapi/groups/file"
import {
  ExperimentalPaths,
  SessionListQuery as ExperimentalSessionListQuery,
  ToolListQuery,
} from "../../src/server/routes/instance/httpapi/groups/experimental"
import { InstancePaths, VcsDiffQuery } from "../../src/server/routes/instance/httpapi/groups/instance"
import { WorkspacePaths } from "../../src/server/routes/instance/httpapi/groups/workspace"
import {
  FlightRecorderQuery,
  FlightRecorderRowsQuery,
  FlightRecorderSummaryQuery,
  ListQuery as SessionListQuery,
  MessagesQuery,
  SessionPaths,
} from "../../src/server/routes/instance/httpapi/groups/session"
import { PtyPaths } from "../../src/server/routes/instance/httpapi/groups/pty"
import { MessagesQuery as V2MessagesQuery } from "../../src/server/routes/instance/httpapi/groups/v2/message"
import { SessionsQuery as V2SessionsQuery } from "../../src/server/routes/instance/httpapi/groups/v2/session"
import { QueryBoolean, QueryBooleanOpenApi } from "../../src/server/routes/instance/httpapi/groups/query"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"
import { it } from "../lib/effect"

const originalWorkspaces = Flag.REDCODE_EXPERIMENTAL_WORKSPACES

type Method = "get" | "post" | "put" | "delete" | "patch"
type QuerySchema = { readonly fields: Record<string, unknown> }
type OpenApiSchema = {
  readonly anyOf?: readonly OpenApiSchema[]
  readonly enum?: readonly string[]
  readonly maximum?: number
  readonly minimum?: number
  readonly pattern?: string
  readonly type?: string
}
type OpenApiParameter = { readonly name: string; readonly in: string; readonly schema?: OpenApiSchema }
type OpenApiOperation = { readonly parameters?: readonly OpenApiParameter[] }

const openApiDriftRoutes = [
  { method: "get", path: SessionPaths.list, query: SessionListQuery },
  { method: "get", path: SessionPaths.messages, query: MessagesQuery },
  { method: "get", path: SessionPaths.flightRecorder, query: FlightRecorderQuery },
  { method: "get", path: SessionPaths.flightRecorderSummary, query: FlightRecorderSummaryQuery },
  { method: "get", path: SessionPaths.flightRecorderRows, query: FlightRecorderRowsQuery },
  { method: "get", path: FilePaths.findFile, query: FindFileQuery },
  { method: "get", path: FilePaths.findText, query: FindTextQuery },
  { method: "get", path: FilePaths.list, query: FileQuery },
  { method: "get", path: ExperimentalPaths.session, query: ExperimentalSessionListQuery },
  { method: "get", path: ExperimentalPaths.tool, query: ToolListQuery },
  { method: "get", path: InstancePaths.vcsDiff, query: VcsDiffQuery },
  { method: "get", path: "/api/session", query: V2SessionsQuery },
  { method: "get", path: "/api/session/:sessionID/message", query: V2MessagesQuery },
] satisfies Array<{ method: Method; path: string; query: QuerySchema }>

const numericSdkQueryParams = [
  { method: "get", path: ExperimentalPaths.session, name: "start", schema: { type: "number" } },
  { method: "get", path: ExperimentalPaths.session, name: "limit", schema: { type: "number" } },
  { method: "get", path: FilePaths.findFile, name: "limit", schema: { type: "integer", minimum: 1, maximum: 200 } },
  { method: "get", path: SessionPaths.list, name: "start", schema: { type: "number" } },
  { method: "get", path: SessionPaths.list, name: "limit", schema: { type: "number" } },
  {
    method: "get",
    path: SessionPaths.flightRecorder,
    name: "limit",
    schema: { type: "integer", minimum: 1, maximum: 50 },
  },
  {
    method: "get",
    path: SessionPaths.flightRecorderSummary,
    name: "from",
    schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    method: "get",
    path: SessionPaths.flightRecorderSummary,
    name: "to",
    schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    method: "get",
    path: SessionPaths.flightRecorderRows,
    name: "from",
    schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    method: "get",
    path: SessionPaths.flightRecorderRows,
    name: "to",
    schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  {
    method: "get",
    path: SessionPaths.flightRecorderRows,
    name: "limit",
    schema: { type: "integer", minimum: 1, maximum: 50 },
  },
  {
    method: "get",
    path: SessionPaths.messages,
    name: "limit",
    schema: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
  },
  { method: "get", path: "/api/session", name: "limit", schema: { type: "number" } },
  { method: "get", path: "/api/session", name: "start", schema: { type: "number" } },
  { method: "get", path: "/api/session/:sessionID/message", name: "limit", schema: { type: "number" } },
] satisfies Array<{ method: Method; path: string; name: string; schema: OpenApiSchema }>

const booleanSdkQueryParams = [
  { method: "get", path: ExperimentalPaths.session, name: "roots" },
  { method: "get", path: ExperimentalPaths.session, name: "archived" },
  { method: "get", path: SessionPaths.list, name: "roots" },
  { method: "get", path: "/api/session", name: "roots" },
  { method: "get", path: InstancePaths.vcsDiff, name: "patch" },
] satisfies Array<{ method: Method; path: string; name: string }>

const queryParamPatterns = [
  { method: "get", path: SessionPaths.diff, name: "messageID", pattern: "^msg" },
] satisfies Array<{ method: Method; path: string; name: string; pattern: string }>

const pathParamPatterns = [
  { method: "get", path: SessionPaths.get, name: "sessionID", pattern: "^ses" },
  { method: "get", path: SessionPaths.message, name: "messageID", pattern: "^msg" },
  { method: "patch", path: SessionPaths.updatePart, name: "partID", pattern: "^prt" },
  { method: "post", path: SessionPaths.permissions, name: "permissionID", pattern: "^per" },
  { method: "post", path: "/permission/:requestID/reply", name: "requestID", pattern: "^per" },
  { method: "post", path: "/question/:requestID/reply", name: "requestID", pattern: "^que" },
  { method: "put", path: PtyPaths.update, name: "ptyID", pattern: "^pty" },
  { method: "delete", path: WorkspacePaths.remove, name: "id", pattern: "^wrk" },
] satisfies Array<{ method: Method; path: string; name: string; pattern: string }>

function request(url: string, init?: RequestInit) {
  return Effect.promise(async () => Server.Default().app.request(url, init))
}

function withTmp<A, E, R>(
  options: Parameters<typeof tmpdir>[0],
  fn: (tmp: Awaited<ReturnType<typeof tmpdir>>) => Effect.Effect<A, E, R>,
) {
  return Effect.acquireRelease(
    Effect.promise(() => tmpdir(options)),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap(fn))
}

function openApiPath(path: string) {
  return path.replace(/:([A-Za-z0-9_]+)/g, "{$1}")
}

function queryParameter(operation: OpenApiOperation | undefined, name: string) {
  return (operation?.parameters ?? []).find((param) => param.in === "query" && param.name === name)
}

function pathParameter(operation: OpenApiOperation | undefined, name: string) {
  return (operation?.parameters ?? []).find((param) => param.in === "path" && param.name === name)
}

afterEach(async () => {
  Flag.REDCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})

// Regression for the "OpenAPI advertises ?directory&workspace, runtime
// rejects them" drift class. Each affected route must accept both params
// without 400.
describe("httpapi query schema drift", () => {
  it.effect(
    "boolean query schema accepts only true and false strings",
    Effect.sync(() => {
      const decode = Schema.decodeUnknownSync(QueryBoolean)
      const encode = Schema.encodeUnknownSync(QueryBoolean)

      expect(decode("true")).toBe(true)
      expect(decode("false")).toBe(false)
      expect(encode(true)).toBe("true")
      expect(encode(false)).toBe("false")

      for (const input of ["1", "yes", "True", "", true, false]) {
        expect(() => decode(input)).toThrow()
      }
    }),
  )

  it.effect(
    "OpenAPI query params are declared by runtime query schemas",
    Effect.sync(() => {
      const spec = OpenApi.fromApi(PublicApi)
      for (const route of openApiDriftRoutes) {
        const operation = spec.paths[openApiPath(route.path)]?.[route.method]
        if (!operation) throw new Error(`Missing ${route.method} ${route.path} in OpenAPI`)
        for (const param of operation.parameters ?? []) {
          if (param.in === "query") expect(Object.hasOwn(route.query.fields, param.name), `${route.path}?${param.name}`).toBe(true)
        }
      }
    }),
  )

  it.effect(
    "OpenAPI query and path schemas preserve compatibility metadata",
    Effect.sync(() => {
      const spec = OpenApi.fromApi(PublicApi)
      for (const expected of numericSdkQueryParams) {
        expect(
          queryParameter(spec.paths[openApiPath(expected.path)]?.[expected.method], expected.name)?.schema,
          `${expected.method.toUpperCase()} ${expected.path} ${expected.name}`,
        ).toEqual(expected.schema)
      }
      for (const expected of booleanSdkQueryParams) {
        expect(
          queryParameter(spec.paths[openApiPath(expected.path)]?.[expected.method], expected.name)?.schema,
          `${expected.method.toUpperCase()} ${expected.path} ${expected.name}`,
        ).toEqual(QueryBooleanOpenApi)
      }
      for (const expected of queryParamPatterns) {
        expect(
          queryParameter(spec.paths[openApiPath(expected.path)]?.[expected.method], expected.name)?.schema,
          `${expected.method.toUpperCase()} ${expected.path} ${expected.name}`,
        ).toEqual({ type: "string", pattern: expected.pattern })
      }
      for (const expected of pathParamPatterns) {
        expect(
          pathParameter(spec.paths[openApiPath(expected.path)]?.[expected.method], expected.name)?.schema,
          `${expected.method.toUpperCase()} ${expected.path} ${expected.name}`,
        ).toEqual({ type: "string", pattern: expected.pattern })
      }
      // 261118 Red 复合游标 `updated:id`：字符串优先，纯数字仍按旧式时间游标兼容
      expect(
        queryParameter(spec.paths[openApiPath(ExperimentalPaths.session)]?.get, "cursor")?.schema,
        "GET /experimental/session cursor",
      ).toEqual({ anyOf: [{ type: "string" }, { type: "number" }] })
    }),
  )

  it.live(
    "instance routes accept directory and workspace without a schema rejection",
    withTmp({ config: { formatter: false, lsp: false } }, (tmp) =>
      Effect.gen(function* () {
        for (const route of [
          "/session",
          `/session/${SessionID.descending()}/message?limit=80`,
          "/find/file?query=foo",
          "/find?pattern=foo",
          "/file?path=foo",
          "/experimental/session",
          "/experimental/tool?provider=anthropic&model=claude",
          "/vcs/diff?mode=working",
        ]) {
          const url = new URL(route, "http://localhost")
          url.searchParams.set("directory", tmp.path)
          url.searchParams.set("workspace", "ws_test")
          expect((yield* request(url.pathname + url.search)).status, route).not.toBe(400)
        }
      }),
    ),
  )

  it.live(
    "flight history rejects malformed cursors and invalid page sizes, not as empty history",
    withTmp({ config: { formatter: false, lsp: false } }, (tmp) =>
      Effect.gen(function* () {
        const query = `directory=${encodeURIComponent(tmp.path)}`
        const response = yield* request(`/session?${query}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
        expect(response.status).toBe(200)
        const { id } = yield* Effect.promise(() => response.json() as Promise<{ id: string }>)
        const uri = `/session/${id}/flight-recorder?${query}`
        for (const fields of ["before=bad", "limit=0", "limit=51", "limit=1.5", "source=both"]) {
          expect((yield* request(`${uri}&${fields}`)).status, fields).toBe(400)
        }
        expect((yield* request(`/session/${SessionID.descending()}/flight-recorder?${query}`)).status).toBe(404)
        const empty = yield* request(`${uri}&limit=1`)
        expect(empty.status).toBe(200)
        expect(yield* Effect.promise(() => empty.json())).toEqual({ items: [] })
      }),
    ),
  )

  it.live(
    "global flight history rejects invalid ranges and cursors, and reports empty coverage",
    withTmp({ config: { formatter: false, lsp: false } }, (tmp) =>
      Effect.gen(function* () {
        const query = `directory=${encodeURIComponent(tmp.path)}`
        const base = "/session/flight-recorder"
        for (const fields of ["from=10&to=5", "from=-1", "from=1.5", "before=bad"]) {
          expect((yield* request(`${base}/summary?${query}&${fields}`)).status, fields).toBe(400)
        }
        for (const fields of ["limit=0", "limit=51", "limit=1.5", "source=both", "before=bad"]) {
          expect((yield* request(`${base}/rows?${query}&${fields}`)).status, fields).toBe(400)
        }
        const summary = yield* request(`${base}/summary?${query}`)
        expect(summary.status).toBe(200)
        const body = yield* Effect.promise(
          () =>
            summary.json() as Promise<{
              steps: { samples: number }
              requests: { samples: number }
              missByPrefix: unknown[]
              truncated: boolean
              retention: { requestsPerSession: number }
              coverage: { steps: { scanned: number; truncated: boolean } }
            }>,
        )
        expect(body.steps.samples).toBe(0)
        expect(body.requests.samples).toBe(0)
        expect(body.missByPrefix).toEqual([])
        expect(body.truncated).toBe(false)
        expect(body.retention.requestsPerSession).toBe(128)
        expect(body.coverage.steps).toEqual({ scanned: 0, truncated: false })
      }),
    ),
  )

  it.live(
    "vcs diff supports metadata and exact selected-file HTTP reads",
    withTmp({ git: true }, (tmp) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => Bun.write(path.join(tmp.path, "review.txt"), "new line"))
        const url = `/vcs/diff?mode=git&directory=${encodeURIComponent(tmp.path)}`
        const inventory = yield* request(url + "&patch=false")
        expect(inventory.status).toBe(200)
        expect(yield* Effect.promise(() => inventory.json())).toEqual([
          { file: "review.txt", additions: 1, deletions: 0, status: "added" },
        ])
        const selected = yield* request(url + "&file=review.txt")
        expect(selected.status).toBe(200)
        expect(yield* Effect.promise(() => selected.json())).toEqual([
          { file: "review.txt", additions: 1, deletions: 0, status: "added", patch: expect.stringContaining("+new line") },
        ])
      }),
    ),
  )

})
