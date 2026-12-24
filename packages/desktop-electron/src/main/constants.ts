import { app } from "electron"
import { resolveIdentity, type Channel } from "./identity"

const raw = import.meta.env.OPENCODE_CHANNEL

export const CHANNEL: Channel = raw === "local" || raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const VERSION = app.isPackaged ? app.getVersion() : (process.env.OPENCODE_VERSION ?? app.getVersion())

export const PRIVATE_QA = app.isPackaged && import.meta.env.OPENCODE_SIGMA_QA === "1"

const identity = PRIVATE_QA
  ? { appName: "SigmaAgents QA", appID: "ai.opencode.sigma.qa", appUserModelID: "ai.opencode.sigma.qa" }
  : resolveIdentity(CHANNEL, app.isPackaged)

export const APP_NAME = identity.appName

export const APP_ID = identity.appID

export const APP_USER_MODEL_ID = identity.appUserModelID
