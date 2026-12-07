import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Button } from "@redcode-ai/ui/button"
import { DateTime, IANAZone } from "luxon"
import { For, Show, onCleanup, onMount } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { useGlobalSDK } from "@/context/global-sdk"
import { useLanguage } from "@/context/language"

export function SettingsReminders() {
  return <ReminderSettingsPanel api={useGlobalSDK().client.global.reminder} />
}

export function ReminderSettingsPanel(props: { api: OpencodeClient["global"]["reminder"] }) {
  const language = useLanguage()
  const api = props.api
  type Data = NonNullable<Awaited<ReturnType<typeof api.list>>["data"]>
  const [state, set] = createStore({
    text: "",
    kind: "once",
    date: "",
    time: "17:00",
    weekday: 5,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    busy: false,
    error: false,
    loadError: false,
    data: undefined as Data | undefined,
  })
  const t = (
    key:
      | "title"
      | "description"
      | "text"
      | "once"
      | "weekly"
      | "repeat"
      | "date"
      | "weekday"
      | "time"
      | "zone"
      | "add"
      | "planned"
      | "history"
      | "empty"
      | "paused"
      | "complete"
      | "pause"
      | "resume"
      | "run"
      | "error"
      | "delete"
      | "confirmDelete",
  ) => language.t(`settings.reminder.${key}`)
  const weekdays = new Intl.DateTimeFormat(language.locale(), { weekday: "long", timeZone: "UTC" })
  const format = (at: number, timeZone?: string) =>
    new Date(at).toLocaleString(language.locale(), {
      timeZone,
      dateStyle: "medium",
      timeStyle: "short",
    })
  let generation = 0
  async function reload() {
    const current = ++generation
    try {
      const result = await api.list()
      if (current === generation) {
        set("loadError", false)
        if (result.data) set("data", reconcile(result.data))
      }
    } catch (error) {
      if (current === generation) throw error
    }
  }
  async function apply(fn: () => Promise<unknown>) {
    if (state.busy) return
    set({ busy: true, error: false })
    try {
      await fn()
      await reload()
    } catch {
      set("error", true)
    } finally {
      set("busy", false)
    }
  }

  onMount(() => {
    const load = () => {
      if (!state.busy) void reload().catch(() => set("loadError", true))
    }
    load()
    const timer = setInterval(load, 5000)
    onCleanup(() => {
      generation++
      clearInterval(timer)
    })
  })

  return (
    <section class="settings-page-body flex flex-col gap-4" data-component="settings-reminders">
      <header class="gui-v2-settings-panel-head">
        <div>
          <h2 class="text-16-medium">{t("title")}</h2>
          <p>{t("description")}</p>
        </div>
      </header>
      <form
        class="reminder-form flex flex-col gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          void apply(async () => {
            if (!IANAZone.isValidZone(state.zone.trim())) throw new Error("Invalid reminder time zone")
            const [hour = 0, minute = 0] = state.time.split(":").map(Number)
            const schedule =
              state.kind === "weekly"
                ? { kind: "weekly" as const, weekday: state.weekday, hour, minute, zone: state.zone.trim() }
                : { kind: "once" as const, at: DateTime.fromISO(state.date, { zone: state.zone.trim() }).toMillis() }
            if (schedule.kind === "once" && !Number.isFinite(schedule.at)) throw new Error("Invalid reminder time")
            await api.create({ text: state.text.trim(), schedule })
            set("text", "")
          })
        }}
      >
        <label class="flex flex-col gap-1">
          {t("text")}
          <input
            class="border border-border-base rounded px-2 py-1"
            required
            maxLength={500}
            value={state.text}
            onInput={(ev) => set("text", ev.currentTarget.value)}
          />
        </label>
        <div class="reminder-schedule flex flex-wrap items-end gap-3">
          <label class="flex flex-col gap-1">
            {t("repeat")}
            <select value={state.kind} onChange={(ev) => set("kind", ev.currentTarget.value)}>
              <option value="once">{t("once")}</option>
              <option value="weekly">{t("weekly")}</option>
            </select>
          </label>
          <Show
            when={state.kind === "weekly"}
            fallback={
              <label class="flex flex-col gap-1">
                {t("date")}
                <input
                  type="datetime-local"
                  required
                  value={state.date}
                  onInput={(ev) => set("date", ev.currentTarget.value)}
                />
              </label>
            }
          >
            <label class="flex flex-col gap-1">
              {t("weekday")}
              <select value={state.weekday} onChange={(ev) => set("weekday", Number(ev.currentTarget.value))}>
                <For each={[1, 2, 3, 4, 5, 6, 7]}>
                  {(day) => <option value={day}>{weekdays.format(new Date(Date.UTC(2026, 0, day + 4)))}</option>}
                </For>
              </select>
            </label>
            <label class="flex flex-col gap-1">
              {t("time")}
              <input type="time" required value={state.time} onInput={(ev) => set("time", ev.currentTarget.value)} />
            </label>
          </Show>
          <label class="flex flex-col gap-1">
            {t("zone")}
            <input
              class="border border-border-base rounded px-2 py-1"
              required
              maxLength={128}
              value={state.zone}
              onInput={(ev) => set("zone", ev.currentTarget.value)}
            />
          </label>
        </div>
        <div class="reminder-submit">
          <Button type="submit" variant="primary" icon="plus" disabled={state.busy || !state.text.trim()}>
            {t("add")}
          </Button>
        </div>
      </form>
      <Show when={state.error || state.loadError}>
        <p role="alert">{t("error")}</p>
      </Show>
      <Show when={state.data}>
        {(data) => (
          <>
            <section class="reminder-planned">
              <h3 class="text-14-medium">
                {t("planned")} <span class="reminder-count">{data().reminders.length}</span>
              </h3>
              <div class="reminder-list">
                <For each={data().reminders} fallback={<p class="reminder-empty">{t("empty")}</p>}>
                  {(row) => (
                    <article
                      class="flex flex-wrap items-center justify-between border-b border-border-base pb-2 gap-2"
                      data-status={row.paused ? "paused" : row.next_at == null ? "complete" : "scheduled"}
                    >
                      <div class="min-w-0 break-words">
                        <p>{row.text}</p>
                        <small>
                          {row.paused
                            ? t("paused")
                            : row.next_at == null
                              ? t("complete")
                              : format(row.next_at, row.schedule.kind === "weekly" ? row.schedule.zone : undefined)}
                        </small>
                      </div>
                      <div class="reminder-actions flex gap-2">
                        <Show when={row.next_at != null}>
                          <Button
                            variant="ghost"
                            disabled={state.busy}
                            onClick={() =>
                              void apply(() => api.action({ id: row.id, action: row.paused ? "resume" : "pause" }))
                            }
                          >
                            {t(row.paused ? "resume" : "pause")}
                          </Button>
                        </Show>
                        <Button
                          variant="ghost"
                          disabled={state.busy}
                          onClick={() => void apply(() => api.action({ id: row.id, action: "run" }))}
                        >
                          {t("run")}
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={state.busy}
                          onClick={() => {
                            if (window.confirm(t("confirmDelete")))
                              void apply(() => api.action({ id: row.id, action: "delete" }))
                          }}
                        >
                          {t("delete")}
                        </Button>
                      </div>
                    </article>
                  )}
                </For>
              </div>
            </section>
            <Show when={data().history.length}>
              <section class="reminder-history">
                <h3 class="text-14-medium">{t("history")}</h3>
                <ol class="flex flex-col gap-2">
                  <For each={data().history}>
                    {(row) => (
                      <li class="break-words">
                        <time dateTime={new Date(row.delivered_at).toISOString()}>{format(row.delivered_at)}</time>{" "}
                        <span>{row.text}</span>
                      </li>
                    )}
                  </For>
                </ol>
              </section>
            </Show>
          </>
        )}
      </Show>
    </section>
  )
}
