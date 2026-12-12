/*
 * 工程页新增部分的独立文案：Shell 选择与只读能力清单。
 * 单独一份是为了支持 {count} 这类参数，全局 strings.ts 的 t() 不接受参数。
 * 语言取自 strings.ts 导出的 guiV2Locale。
 */
import type { GuiV2Locale } from "./strings"
import { guiV2Locale } from "./strings"

const en = {
  "tiers.title": "Subagent model tiers",
  "tiers.hint": "Choose models and reasoning effort, then save each role separately. New tasks use Light unless specified.",
  "tiers.search": "Search models or providers",
  "tiers.unsaved": "Unsaved",
  "tiers.light": "Light",
  "tiers.strong": "Strong",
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
  "tiers.title": "子代理模型档位",
  "tiers.hint": "为每档选择模型和推理强度，按角色分别保存。新任务未指定时使用轻量档。",
  "tiers.search": "搜索模型或供应商",
  "tiers.unsaved": "未保存",
  "tiers.light": "轻量",
  "tiers.strong": "更强",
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

const ja: Record<SettingsCodeKey, string> = {
  "tiers.title": "サブエージェントのモデル",
  "tiers.hint": "モデルと推論強度を選び、役割ごとに保存します。新規タスクは指定がなければ軽量を使います。",
  "tiers.search": "モデルやプロバイダーを検索",
  "tiers.unsaved": "未保存",
  "tiers.light": "軽量",
  "tiers.strong": "高性能",
  "tiers.choose": "モデルを選択",
  "tiers.empty": "選択できるモデルがありません。プロバイダーを接続するか、モデル設定で表示を有効にしてください。",
  "tiers.unavailable": "利用不可または非表示 · {id}",
  "tiers.duplicate": "各段階に別のモデルを選択してください。",
  "tiers.shared": "同じプロバイダーのため、利用上限に達しても自動で切り替わりません。",
  "tiers.save": "保存",
  "tiers.reset": "既定に戻す",
  "shell.title": "シェル",
  "shell.hint": "ターミナルと agent の bash ツールが既定で使うシェル。候補はこのマシンから取得します。",
  "shell.system": "システムの既定",
  "shell.routing": "Agent bash のルーティング",
  "shell.routing.hint": "Windows のみ: agent の bash ツールが使うシェル。ユーザー自身のコマンドとターミナルには影響しません。",
  "shell.routing.legacy": "既定のシェルに従う",
  "shell.routing.git-bash": "Git Bash",
  "shell.routing.powershell": "PowerShell",
  "inventory.title": "現在使える機能",
  "inventory.hint": "サーバーが現在公開している内容の読み取り専用表示。変更は設定ファイルで行います。",
  "inventory.skills": "スキル",
  "inventory.commands": "コマンド",
  "inventory.tools": "ツール",
  "inventory.instructions": "注入される指示",
  "inventory.count": "{count} 件",
  "inventory.empty": "まだ何もありません。",
  "inventory.loading": "読み込み中…",
  "inventory.failed": "この一覧を読み取れませんでした。",
  "inventory.instructions.total": "{bytes} / {budget} を使用",
}

const dictionaries: Record<GuiV2Locale, Record<SettingsCodeKey, string>> = { en, zh, ja }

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
