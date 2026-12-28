// oc-google in the OpenCode TUI: /google opens what Settings > Google shows in OpenCode Desktop:
// accounts, the OAuth client's secret in a masked field, browser sign-in, permissions, what
// agents are waiting for, export and import.
import { accountItems, accountSummary, define, newAccountItem, openLink, submenu, type Admin } from "./tui-admin.js"
import { GoogleRpc, inherited, type StateView } from "./rpc.js"

const LABELS: Record<string, string> = { read: "read", write: "change (create, edit, move, trash)", share: "share (who has access)", delete: "delete permanently", overwrite: "restore over local files", manage: "edit account", remove: "remove account" }
const CAPABILITIES = ["read", "write", "share", "delete", "overwrite", "manage", "remove"]

export default define<StateView>({
  id: "oc-google.tui",
  title: "Google",
  slash: "google",
  description: "Google Drive, Docs, Sheets and Slides: your OAuth client, sign-in, permissions",
  rpc: GoogleRpc,
  bundle: true,
  requests: state => state.requests.map(request => ({
    id: request.id,
    title: `Agent asks for: ${request.label}`,
    ...(request.purpose && { description: request.purpose }),
    run: async (a: Admin) => {
      const secret = await a.secret(`Client secret for ${request.entity}`, "The OAuth client secret of your Desktop app client (Google Auth Platform → Clients)")
      if (secret) await a.try("setSecret", { id: request.entity, secret }, "Client secret saved")
      else if (await a.confirm("Dismiss", `Dismiss the agent's request for ${request.label}?`, "Dismiss")) await a.try("dismissRequest", { id: request.id })
    },
  })),
  menu: state => [
    ...state.accounts.map(account => submenu(account.id, accountSummary(account,
      !account.clientId ? "no client ID" : account.clientSecret === "unset" ? "client secret needed" : account.backupKey === "not copied" ? "save your backup key" : undefined), "Accounts", () => accountItems(account, {
      signIn: !!account.clientId && account.clientSecret === "set",
      ...(account.clientId && { credential: { method: "setSecret", field: "secret", title: "the client secret", description: `of client ${account.clientId}` } }),
      setDefault: true, permissions: { groups: { Google: CAPABILITIES }, labels: LABELS }, inherited,
      extra: [...(account.backupKey === "unset" ? [{
        title: "Enter backup key…", description: "the key you saved, to open encrypted backups made on another computer",
        run: async (a: Admin) => {
          const secret = await a.secret(`Backup key for ${account.id}`, "Checked against the encrypted backups in this Drive")
          if (secret) await a.try("setBackupKey", { id: account.id, secret }, "Backup key saved")
        },
      }] : [{
        title: "Show backup key…", description: "keep a copy in your password manager: encrypted backups cannot be opened without it",
        run: async (a: Admin) => {
          if (!await a.confirm("Backup key", "Show the key on this screen? Anyone who has it and access to the Drive can read the encrypted backups.", "Show")) return
          const shown = await a.try("copyBackupKey", { id: account.id }) as { key?: string } | undefined
          if (shown?.key) await a.alert(`Backup key for ${account.id}`, shown.key)
        },
      }]), {
        title: "Client ID, email and access…", description: account.clientId ?? "not set",
        run: async (a: Admin) => {
          const input = await a.form("updateAccount", account.id, { id: account.id }, { clientId: "client ID (…apps.googleusercontent.com)", preset: "access (full or read)" })
          if (input) await a.try("updateAccount", input, "Saved")
        },
      }],
    }))),
    newAccountItem({ clientId: "client ID (…apps.googleusercontent.com)", email: "Google account email", preset: "access (full, read or custom)" }),
    ...(state.links ? [
      { title: "How to make your OAuth client", category: "Setup", description: "Google Auth Platform: a Desktop app client", run: () => { openLink(state.links.personalMode) } },
      { title: "Turn on the Google APIs", category: "Setup", description: "Drive, Docs, Sheets, Slides, Drive Activity in the API library", run: () => { openLink(state.links.apiLibrary) } },
    ] : []),
  ],
})
