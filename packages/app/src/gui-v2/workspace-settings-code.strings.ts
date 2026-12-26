/*
 * 工程页新增部分的独立文案：Shell 选择与只读能力清单。
 * 单独一份是为了支持 {count} 这类参数，全局 strings.ts 的 t() 不接受参数。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  "composer.title": "Next-step suggestions",
  "composer.off": "Off",
  "composer.rules": "Rules only",
  "composer.model": "Independent model",
  "composer.enable": "Save and enable",
  "composer.charge": "Requests use this provider’s quota.",
  "composer.empty": "No eligible model in this workspace.",
  "composer.catalogFailed": "Couldn't load models.",
  "composer.readFailed": "Couldn't read this setting.",
  "composer.saveFailed": "Couldn't apply this setting.",

  "tools.title": "Parallel tools",
  "tools.limit": "Concurrent reads and searches",
  "tools.default": "Default",
  "tools.serial": "Serial",
  "tools.count": "{count} at once",
  "tools.original": "Use the runtime default. Set a limit to control how many files the model can read or search at once.",
  "tools.hint": "Only built-in reads and searches can overlap. Edits, commands and desktop actions run one at a time.",
  "tools.save": "Save",
  "tools.reset": "Reset to default",
  "tiers.title": "Subagent model tiers",
  "tiers.hint": "Save models and reasoning effort per role. New tasks default to Light for explore and Standard for execute.",
  "tiers.search": "Search models or providers",
  "tiers.unsaved": "Unsaved",
  "tiers.explore.light": "Light",
  "tiers.explore.strong": "Strong",
  "tiers.execute.light": "Standard",
  "tiers.execute.strong": "Complex",
  "tiers.choose": "Select a model",
  "tiers.empty": "No models available. Connect a provider or show a model in Models.",
  "tiers.unavailable": "Unavailable or hidden · {id}",
  "tiers.duplicate": "Choose a different model for each tier.",
  "tiers.shared": "Both models use the same provider. Automatic quota fallback is off.",
  "tiers.save": "Save tiers",
  "tiers.reset": "Use original default",
  "shell.title": "Shell",
  "shell.hint": "The default shell for terminals and the agent's bash tool. Shells are read from this machine.",
  "shell.system": "System default",
  "shell.routing": "Agent bash routing",
  "shell.routing.hint": "Windows only: which shell the agent's bash tool runs in. Your own commands and terminals are unaffected.",
  "shell.routing.legacy": "Follow the default shell",
  "shell.routing.git-bash": "Git Bash",
  "shell.routing.powershell": "PowerShell",
  "inventory.title": "Available capabilities",
  "inventory.hint": "Read-only view of what this server currently exposes. Changes are made in the config files.",
  "inventory.skills": "Skills",
  "inventory.commands": "Commands",
  "inventory.tools": "Tools",
  "inventory.instructions": "Injected instructions",
  "inventory.count": "{count} items",
  "inventory.empty": "Nothing here yet.",
  "inventory.loading": "Loading…",
  "inventory.failed": "Couldn't read this list.",
  "inventory.instructions.total": "{bytes} of {budget} used",
} as const

export type SettingsCodeKey = keyof typeof en

const zh: Record<SettingsCodeKey, string> = {
  "composer.title": "下一步联想",
  "composer.off": "关闭",
  "composer.rules": "仅规则",
  "composer.model": "独立模型",
  "composer.enable": "保存并启用",
  "composer.charge": "请求计入所选供应商额度。",
  "composer.empty": "当前没有符合条件的模型。",
  "composer.catalogFailed": "没能读取模型列表。",
  "composer.readFailed": "没能读取这项设置。",
  "composer.saveFailed": "没能应用这项设置。",

  "tools.title": "工具并行",
  "tools.limit": "同时读取和搜索的工具数",
  "tools.default": "默认",
  "tools.serial": "串行",
  "tools.count": "{count} 路",
  "tools.original": "沿用当前运行时的调度。向右滑动可限制每一步同时进行的读取和搜索。",
  "tools.hint": "仅内置读取、搜索可并行。改文件、执行命令和操作电脑始终逐项进行。",
  "tools.save": "保存",
  "tools.reset": "恢复默认",
  "tiers.title": "子代理模型档位",
  "tiers.hint": "模型和推理强度按角色保存。新任务未指定档位时，explore 用「轻量」，execute 用「常规」。",
  "tiers.search": "搜索模型或供应商",
  "tiers.unsaved": "未保存",
  "tiers.explore.light": "轻量",
  "tiers.explore.strong": "更强",
  "tiers.execute.light": "常规",
  "tiers.execute.strong": "攻坚",
  "tiers.choose": "选择模型",
  "tiers.empty": "没有可选模型。请连接供应商，或在「模型」设置中显示模型。",
  "tiers.unavailable": "不可用或已隐藏 · {id}",
  "tiers.duplicate": "请为两档选择不同的模型。",
  "tiers.shared": "两档使用同一供应商，额度耗尽时不会自动换档。",
  "tiers.save": "保存双模型",
  "tiers.reset": "恢复原默认",
  "shell.title": "Shell",
  "shell.hint": "终端和 agent 的 bash 工具默认使用的 Shell，候选项来自本机。",
  "shell.system": "跟随系统默认",
  "shell.routing": "Agent bash 路由",
  "shell.routing.hint": "仅 Windows：agent 的 bash 工具用哪个 Shell。你自己的命令和终端不受影响。",
  "shell.routing.legacy": "跟随默认 Shell",
  "shell.routing.git-bash": "Git Bash",
  "shell.routing.powershell": "PowerShell",
  "inventory.title": "当前可用能力",
  "inventory.hint": "只读展示服务端当前暴露的内容；增删改仍在配置文件里做。",
  "inventory.skills": "技能",
  "inventory.commands": "命令",
  "inventory.tools": "工具",
  "inventory.instructions": "注入的指令",
  "inventory.count": "{count} 项",
  "inventory.empty": "这里还没有内容。",
  "inventory.loading": "加载中…",
  "inventory.failed": "没能读取这份清单。",
  "inventory.instructions.total": "已用 {bytes} / {budget}",
}

const dictionaries: Record<GuiV2Locale, Record<SettingsCodeKey, string>> = { en, zh }

export function settingsCodeT(key: SettingsCodeKey, params?: Record<string, string | number>) {
  const template = dictionaries[guiV2Locale][key]
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`))
}

// 指令清单的字节数可能是 "Infinity" 等字符串，这里统一成人读得懂的写法。
export function formatInstructionBytes(value: number | string | undefined) {
  if (value === undefined) return "—"
  if (typeof value === "string") return value
  if (!Number.isFinite(value)) return String(value)
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${(value / (1024 * 1024)).toFixed(1)} MB`
}
