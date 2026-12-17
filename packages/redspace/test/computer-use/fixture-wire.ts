// Only the transport. Each test still owns the exact native payload and result.
export function fixtureWire(role: "capture" | "watch") {
  return `
    let current
    let count = 0
    function respond(value) {
      const field = /^(failed|blocked|busy|gone|locked|error|rejected|unsupported|empty|unknown)$/.test(value) ? "error" : "result"
      return JSON.stringify({id: current.id, [field]: value})
    }
    function receive(raw, run) {
      const msg = JSON.parse(raw)
      if (msg.type === 'hello' && msg.role === '${role}' && msg.protocol === 1 && msg.nonce) {
        process.stdout.write(JSON.stringify({...msg, type:"ready"}) + "\\n")
        return
      }
      if (msg.type === 'cancel') {
        process.stdout.write(JSON.stringify({type:"cancelled",id:msg.id}) + "\\n")
        return
      }
      if (msg.type === 'dispatch' && msg.id === current.id && current.method.startsWith("send ")) {
        return run(current.method)
      }
      if (msg.id !== ++count || !msg.method) process.exit(4)
      current = msg
      if (msg.method.startsWith("send ")) {
        process.stdout.write(JSON.stringify({type:"prepare",id:msg.id}) + "\\n")
        return
      }
      run(msg.method)
    }
  `
}
