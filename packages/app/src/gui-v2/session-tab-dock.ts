import { createContext, type JSX } from "solid-js"

export const SessionTabDock = createContext<() => JSX.Element>()
