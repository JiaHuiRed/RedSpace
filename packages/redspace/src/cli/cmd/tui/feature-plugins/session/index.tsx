import type { InternalTuiPlugin } from "../../plugin/internal"
import { DialogSessionList } from "../../component/dialog-session-list"

const plugin: InternalTuiPlugin = {
  id: "internal:session-switcher",
  async tui(api) {
    api.slots.register<{ session_switcher: {} }>({
      slots: {
        session_switcher: () => <DialogSessionList preview />,
      },
    })
  },
}

export default plugin
