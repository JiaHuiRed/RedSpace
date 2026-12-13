import { describe, expect, test } from "bun:test"
import path from "path"
import { fileURLToPath } from "url"
import { formatSdkSource, generateSdk } from "../../../sdk/js/script/codegen"
import { createOpencodeClient } from "@redcode-ai/sdk/v2/client"
import { tmpdir } from "../fixture/fixture"

const specFile = fileURLToPath(new URL("../../../sdk/openapi.json", import.meta.url))
const generated = fileURLToPath(new URL("../../../sdk/js/src/v2/gen/", import.meta.url))

function files(directory: string) {
  return Array.from(new Bun.Glob("**/*.ts").scanSync(directory), (file) => file.replaceAll("\\", "/")).sort()
}

describe("API / OpenAPI / generated SDK contract", () => {
  test("generated SDK files match the committed OpenAPI spec", async () => {
    await using tmp = await tmpdir({ bare: true })
    const output = path.join(tmp.path, "gen")
    await generateSdk(specFile, output)
    const expected = files(output)
    expect(expected).toContain("sdk.gen.ts")
    expect(files(generated)).toEqual(expected)
    for (const file of expected) {
      const filepath = path.join(generated, file)
      const source = await Bun.file(path.join(output, file)).text()
      expect(await Bun.file(filepath).text(), `SDK drift in ${file}`).toBe(await formatSdkSource(source, filepath))
    }
  })

  test("both generated config updates send the config argument as the JSON body", async () => {
    const sent: Array<{ path: string; body: unknown }> = []
    const client = createOpencodeClient({
      baseUrl: "http://localhost",
      fetch: Object.assign(
        async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          const request = new Request(input, init)
          const body: unknown = await request.json()
          sent.push({ path: new URL(request.url).pathname, body })
          return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })
        },
        { preconnect() {} },
      ),
    })
    const config = { model: "sdk-contract-test" }
    await client.config.update({ config }, { throwOnError: true })
    await client.global.config.update({ config }, { throwOnError: true })
    expect(sent).toEqual([
      { path: "/config", body: config },
      { path: "/global/config", body: config },
    ])
  })
})
