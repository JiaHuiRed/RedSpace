// Developer checkout only: keep the distributed CLI and servers opt-in.
process.env.REDCODE_EXPERIMENTAL_RUN_CODE ??= "true"
await import("../src/index")
export {}
