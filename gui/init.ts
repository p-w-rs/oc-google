// oc-google in OpenCode Desktop: the Google tab of Settings › Accounts (the page itself is shared; see accounts.ts).
import plugin from "@opencode/plugin"
import { setupAccounts } from "./accounts"

export default plugin.defineWindow(ctx => {
  setupAccounts(ctx, { service: "google", rpcId: "oc-google.admin", title: "Google", icon: "folder" })
})
