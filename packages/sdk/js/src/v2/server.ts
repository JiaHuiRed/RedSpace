import type { Config } from "./gen/types.gen.js"
import * as runtime from "../server-process.js"

export type ServerOptions = runtime.ServerOptions<Config>
export type TuiOptions = runtime.TuiOptions<Config>

export const createOpencodeServer = runtime.createOpencodeServer<Config>
export const createOpencodeTui = runtime.createOpencodeTui<Config>
