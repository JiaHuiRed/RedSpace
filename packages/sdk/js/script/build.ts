#!/usr/bin/env bun
import { fileURLToPath } from "url"

const dir = fileURLToPath(new URL("..", import.meta.url))
process.chdir(dir)

import { $ } from "bun"
import path from "path"

import { generateSdk } from "./codegen"

// 显式构建会覆写受跟踪源码。Turbo 测试只跟踪依赖包输入，契约测试在临时目录生成对照。
const redcode = path.resolve(dir, "../../redspace")

await $`bun dev generate > ${dir}/openapi.json`.cwd(redcode)

await generateSdk("./openapi.json", "./src/v2/gen")

await $`bun prettier --write src/gen`
await $`bun prettier --write src/v2`
await $`rm -rf dist`
// 清空 dist 后强制重新编译，旧 tsbuildinfo 可能让 tsc 跳过所有输出。
await $`bun tsc --build --force`
await $`rm openapi.json`
