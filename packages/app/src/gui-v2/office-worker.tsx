import { Show } from "solid-js"

const hair = [
  { base: "#372944", light: "#6a4d70", shape: "M3 6h2V4h3V3h7v1h4v2h2v9h-4v-4h-3V9h-3v2H7v5H3z" },
  { base: "#603f4d", light: "#a0695b", shape: "M3 6h2V4h4V2h7v2h4v3h2v7h-4v-3h-3V8h-3v3H8v4H3z" },
  { base: "#383d58", light: "#6a7698", shape: "M2 7h2V5h3V3h11v2h3v2h2v10h-4v-6h-4V9h-4v2H7v6H2z" },
  { base: "#785348", light: "#b68768", shape: "M3 6h3V4h4V3h8v2h3v3h1v6h-5v-4h-3V8h-3v3H7v4H3z" },
] as const

const whiteHair = { base: "#cbc4e9", light: "#fff2ff", shape: "M2 7h3V5h3V3h9v2h3v2h2v11h-4v-7h-4V9h-3v2H7v7H2z" }

export function OfficeWorker(props: { dragon: boolean; variant: number; standing?: boolean; walking?: boolean }) {
  const palette = () => props.dragon ? whiteHair : hair[props.variant % hair.length]!
  return (
    <svg
      class="office-worker"
      classList={{ "office-worker-walking": props.walking }}
      data-office-worker={props.dragon ? "dragon" : props.variant}
      viewBox="0 0 26 29"
      shape-rendering="crispEdges"
      aria-hidden="true"
    >
      <path fill="#21192c" d="M7 19h11v2h3v6h-3v2h-4v-4h-3v4H7v-2H4v-6h3z" />
      <Show when={props.dragon}>
        <path fill="#9d8ec5" d="M19 23h3v-2h3v4h-2v2h-5v-2h1z" />
      </Show>
      <path fill="var(--desk-color, #ded3fc)" d="M8 20h10v2h2v4H6v-4h2z" />
      <path fill="#5d4869" d="M8 24h10v2H8zM14 21h2v2h-2z" />
      <path fill="#ca927e" d="M5 8h14v8h-2v3h-3v2h-4v-2H7v-2H5z" />
      <path fill="#f6c5a5" d="M6 8h12v8h-2v2H7v-2H6z" />
      <path fill={palette().base} d={palette().shape} />
      <path fill={palette().light} d="M7 5h10v1h-4v1H5V6h2z" />
      <Show when={props.dragon}>
        <path fill="#74618c" d="M5 5V1h2v1h2v3zM16 5V2h2V1h2v4z" />
        <path fill="#ead5fa" d="M5 1h2v2H5zM18 1h2v2h-2z" />
      </Show>
      <path class="office-worker-eyes" fill="#34243a" d="M8 12h2v2H8zM14 12h2v2h-2z" />
      <path fill="#f2a28d" d="M7 15h2v1H7zM15 15h2v1h-2z" />
      <Show when={!props.standing}>
        <path class="office-worker-hand" fill="#f6c5a5" d="M4 23h4v2H4z" />
      </Show>
    </svg>
  )
}
