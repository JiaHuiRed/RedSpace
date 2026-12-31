import { Config } from "@/config/config"
import { emptyConsoleState } from "@/config/console-state"
import { Effect, Layer, Option } from "effect"

export function make(overrides: Partial<Config.Interface> = {}) {
  return Config.Service.of({
    onChange: () => Effect.void,
    onLoad: () => Effect.void,
    get: () => Effect.succeed({}),
    getGlobal: () => Effect.succeed({}),
    getGlobalError: () => Effect.succeed(Option.none()),
    getConsoleState: () => Effect.succeed(emptyConsoleState),
    update: () => Effect.void,
    updateGlobal: (config) => Effect.succeed({ info: config, changed: false }),
    removeGlobalMCP: () => Effect.succeed({ files: [] }),
    removeGlobalPermission: () => Effect.succeed({ files: [] }),
    invalidate: () => Effect.void,
    directories: () => Effect.succeed([]),
    waitForDependencies: () => Effect.void,
    ...overrides,
  })
}

export function layer(overrides?: Partial<Config.Interface>) {
  return Layer.succeed(Config.Service, make(overrides))
}

export * as TestConfig from "./config"
