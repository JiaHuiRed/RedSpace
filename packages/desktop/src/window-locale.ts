import { LOCALES, parseStoredLocale } from "../../app/src/i18n/locale"

const prefix = "--redspace-locale="

// GUI V2 在加载模块时就选择词典，早于 LanguageProvider 的异步 storeGet。
// 随建窗参数只传归一化后的语言代码，不阻塞渲染进程等待 IPC。
export function windowLocaleArgs(read: (name: string, key: string) => unknown): string[] {
  for (const [name, key] of [
    ["RedCode.global.dat", "language"],
    ["default.dat", "language.v1"],
  ] as const) {
    try {
      const locale = parseStoredLocale(read(name, key))
      if (locale) return [prefix + locale]
    } catch {
      // 配置文件损坏不能阻止建窗。
    }
  }
  return []
}

export function preloadLocale(args: readonly string[]) {
  return LOCALES.find((locale) => args.includes(prefix + locale))
}
