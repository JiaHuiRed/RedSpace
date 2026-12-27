type Value = number | null | undefined

export function createRecorderNumbers(locale: string, missing = "—", gap = " ") {
  const number = new Intl.NumberFormat(locale)
  const seconds = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
  const amounts = new Map<string, Intl.NumberFormat>()

  return {
    number(value: Value) {
      return value == null || !Number.isFinite(value) ? missing : number.format(value)
    },
    duration(ms: Value) {
      if (ms == null || !Number.isFinite(ms)) return missing
      return Math.abs(ms) < 1000 ? `${number.format(ms)}${gap}ms` : `${seconds.format(ms / 1000)}${gap}s`
    },
    cost(value: Value, code: string | null | undefined, unknown = "?") {
      if (value == null || !Number.isFinite(value)) return missing
      // 原币保留到百万分之一；更小的非零费用改用有效数字，不能显示成免费。
      const micro = value !== 0 && Math.abs(value) < 0.000001
      const currency = code && /^[a-zA-Z]{3}$/.test(code) ? code : ""
      const key = micro ? `${currency}:tiny` : currency
      if (!amounts.has(key)) {
        amounts.set(key, new Intl.NumberFormat(locale, {
          ...(currency && { style: "currency", currency }),
          ...(micro ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 6 }),
        }))
      }
      const amount = amounts.get(key)!.format(value)
      return currency ? amount : amount + (code ? ` ${code}` : gap + unknown)
    },
  }
}
