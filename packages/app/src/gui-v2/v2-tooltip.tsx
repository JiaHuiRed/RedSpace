import { createEffect, createSignal, createUniqueId, onCleanup, onMount, Show, type Accessor, type JSX } from "solid-js"
import { Portal } from "solid-js/web"
import "./v2-tooltip.css"

/**
 * V2 主题下的轻量提示层。刻意不包 DOM：调用方把 trigger 属性摊到已有的
 * button/link 上，气泡由 Portal 固定定位渲染，所以既有选择器、点击与布局都不变。
 *
 * - hover 走短延时；键盘 focus 立即显示，鼠标点击引起的 focus 不算（pointerdown 抑制）。
 * - Escape、失焦、移出、按下指针都会收起；气泡 pointer-events: none，不挡点击。
 * - aria-describedby 只在显示时挂到 trigger；隐藏时不指向不存在的节点。
 */

export type V2TooltipPlacement = "top" | "bottom" | "right"

export type V2TooltipTrigger = {
  readonly "aria-describedby": string | undefined
  onPointerEnter: (event: PointerEvent) => void
  onPointerLeave: () => void
  onPointerDown: () => void
  onPointerUp: () => void
  onPointerCancel: () => void
  onFocusIn: (event: FocusEvent) => void
  onFocusOut: () => void
  onKeyDown: (event: KeyboardEvent) => void
}

export type V2TooltipOptions = {
  label: Accessor<string | undefined>
  placement?: V2TooltipPlacement
  /** hover 出现前的等待；键盘 focus 不受影响。 */
  delay?: number
}

export function createV2Tooltip(options: V2TooltipOptions): {
  trigger: V2TooltipTrigger
  tooltip: () => JSX.Element
} {
  const id = `v2-tooltip-${createUniqueId()}`
  const [open, setOpen] = createSignal(false)
  const [anchor, setAnchor] = createSignal<HTMLElement>()
  let timer: ReturnType<typeof setTimeout> | undefined
  // pointerdown 到 pointerup 之间浏览器会把焦点交给按钮；这段 focus 不是键盘操作。
  let pointerFocus = false

  const stop = () => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
  }

  const hide = () => {
    stop()
    setOpen(false)
  }

  const show = (event: Event, immediate: boolean) => {
    const target = event.currentTarget
    if (!(target instanceof HTMLElement)) return
    if (!options.label()?.trim()) return
    stop()
    const present = () => {
      if (!target.isConnected) return
      setAnchor(target)
      setOpen(true)
    }
    if (immediate) present()
    else timer = setTimeout(present, options.delay ?? 350)
  }

  onCleanup(stop)

  // 打开期间触发器可能被外围状态直接卸载（例如胶囊被探针/分栏收起），浏览器不保证补发
  // pointerleave；这里补连接性检查与窗口失焦收起，避免气泡悬空。
  createEffect(() => {
    if (!open()) return
    const check = setInterval(() => {
      const target = anchor()
      if (!target?.isConnected) hide()
    }, 500)
    const blur = () => hide()
    window.addEventListener("blur", blur)
    onCleanup(() => {
      clearInterval(check)
      window.removeEventListener("blur", blur)
    })
  })

  const trigger: V2TooltipTrigger = {
    get "aria-describedby"() {
      return open() ? id : undefined
    },
    onPointerEnter: (event) => show(event, false),
    onPointerLeave: () => {
      pointerFocus = false
      hide()
    },
    onPointerDown: () => {
      pointerFocus = true
      hide()
    },
    onPointerUp: () => {
      pointerFocus = false
    },
    onPointerCancel: () => {
      pointerFocus = false
    },
    onFocusIn: (event) => {
      if (pointerFocus) return
      show(event, true)
    },
    onFocusOut: () => hide(),
    onKeyDown: (event) => {
      if (event.key === "Escape") hide()
    },
  }

  const tooltip = () => (
    <Show when={open() ? anchor() : undefined} keyed>
      {(target) => (
        <Portal mount={target.closest("dialog[open]") ?? undefined}>
          <V2TooltipBubble
            id={id}
            anchor={target}
            placement={options.placement ?? "top"}
            label={() => options.label() ?? ""}
          />
        </Portal>
      )}
    </Show>
  )

  return { trigger, tooltip }
}

/**
 * One tooltip for simple labelled elements in the V2 shell (including portalled
 * menus). Explicit data attributes keep native titles out of the DOM and avoid
 * allocating one tooltip controller per item in long lists.
 */
export function V2TooltipLayer() {
  const id = `v2-tooltip-${createUniqueId()}`
  const [anchor, setAnchor] = createSignal<{ target: HTMLElement; label: string }>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const trigger = (value: EventTarget | null) =>
    value instanceof Element ? value.closest<HTMLElement>("[data-v2-tooltip]") : null

  const hide = () => {
    clearTimeout(timer)
    setAnchor(undefined)
  }

  const show = (target: HTMLElement, immediate: boolean) => {
    hide()
    const open = () => {
      const label = target.dataset.v2Tooltip?.trim()
      if (label && target.isConnected) setAnchor({ target, label })
    }
    if (immediate) open()
    else timer = setTimeout(open, 350)
  }

  onMount(() => {
    const over = (event: PointerEvent) => {
      if (event.pointerType === "touch") return
      const target = trigger(event.target)
      if (target && target !== trigger(event.relatedTarget)) show(target, false)
    }
    const out = (event: PointerEvent) => {
      const target = trigger(event.target)
      if (target && target !== trigger(event.relatedTarget)) hide()
    }
    const focus = (event: FocusEvent) => {
      const target = trigger(event.target)
      if (target && target.matches(":focus-visible")) show(target, true)
    }
    const blur = (event: FocusEvent) => {
      if (trigger(event.target)) hide()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide()
    }
    const listeners = new AbortController()
    const options = { capture: true, signal: listeners.signal }
    document.addEventListener("pointerover", over, options)
    document.addEventListener("pointerout", out, options)
    document.addEventListener("pointerdown", hide, options)
    document.addEventListener("focusin", focus, options)
    document.addEventListener("focusout", blur, options)
    document.addEventListener("keydown", escape, options)
    window.addEventListener("blur", hide, { signal: listeners.signal })
    onCleanup(() => {
      listeners.abort()
      hide()
    })
  })

  createEffect(() => {
    const current = anchor()?.target
    if (!current) return
    const ids = () => (current.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean)
    current.setAttribute("aria-describedby", [...ids().filter((value) => value !== id), id].join(" "))
    // Filters and menu dismissal can remove an anchor without a pointerout.
    const check = setInterval(() => {
      if (!current.isConnected || current.dataset.v2Tooltip?.trim() !== anchor()?.label) hide()
    }, 200)
    onCleanup(() => {
      clearInterval(check)
      const remaining = ids().filter((value) => value !== id)
      if (remaining.length) current.setAttribute("aria-describedby", remaining.join(" "))
      else current.removeAttribute("aria-describedby")
    })
  })

  return (
    <Show when={anchor()} keyed>
      {(current) => (
        <Portal mount={current.target.closest("dialog[open]") ?? undefined}>
          <V2TooltipBubble id={id} anchor={current.target} placement="top" label={() => current.label} />
        </Portal>
      )}
    </Show>
  )
}

function V2TooltipBubble(props: {
  id: string
  anchor: HTMLElement
  placement: V2TooltipPlacement
  label: Accessor<string>
}) {
  let bubble!: HTMLSpanElement

  const update = () => {
    if (!bubble || !props.anchor.isConnected) return
    const rect = props.anchor.getBoundingClientRect()
    const { width, height } = bubble.getBoundingClientRect()
    // 左栏这类贴边触发器只能往右弹，否则气泡会盖住下面一整列。
    if (props.placement === "right" && rect.right + width + 8 <= window.innerWidth) {
      bubble.dataset.placement = "right"
      bubble.style.left = `${rect.right + 8}px`
      bubble.style.top = `${rect.top + rect.height / 2}px`
      bubble.style.visibility = "visible"
      return
    }
    const half = width / 2
    const center = rect.left + rect.width / 2
    // 先按视口夹住横向位置；测试环境拿不到布局宽度时保持原始中心点。
    const x = width ? Math.max(half + 8, Math.min(center, (window.innerWidth || 0) - half - 8)) : center
    bubble.style.left = `${x}px`
    const top = rect.top >= height + 8 && (props.placement !== "bottom" || rect.bottom + height + 8 > window.innerHeight)
    bubble.dataset.placement = top ? "top" : "bottom"
    bubble.style.top = `${top ? rect.top - 8 : rect.bottom + 8}px`
    bubble.style.visibility = "visible"
  }

  onMount(() => {
    update()
    window.addEventListener("scroll", update, true)
    window.addEventListener("resize", update)
    onCleanup(() => {
      window.removeEventListener("scroll", update, true)
      window.removeEventListener("resize", update)
    })
  })

  // 显示期间文案变化（例如窗口 token 数刷新）时重新量一次宽度。
  createEffect(() => {
    props.label()
    if (bubble) update()
  })

  return (
    <span
      ref={bubble}
      id={props.id}
      role="tooltip"
      data-component="v2-tooltip"
      data-placement={props.placement}
      style={{ visibility: "hidden" }}
    >
      {props.label()}
    </span>
  )
}
