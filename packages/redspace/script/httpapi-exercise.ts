import path from "node:path"

// 与单测共用离线目录。Flag 在首次 import 时取值，须先关掉跨场景的下载和后台安装。
process.env.REDCODE_MODELS_PATH = path.join(import.meta.dir, "../test/tool/fixtures/models-api.json")
process.env.REDCODE_DISABLE_MODELS_FETCH = "1"
process.env.REDCODE_DISABLE_PLUGIN_DEP_INSTALL = "1"

await import("../test/server/httpapi-exercise/index")
