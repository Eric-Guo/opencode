// @refresh reload

import "./diagnostics"
import "./styles.css"
import { render } from "solid-js/web"
import { api } from "./api"
import { DesktopApp, Enrollment } from "./desktop-app"
import { startDesktopMenu } from "./platform/menu"
import { requireRendererRoot } from "./startup/root"
import { desktopVersion, initializeSentry } from "./startup/sentry"

const root = requireRendererRoot()

const version = desktopVersion()

if (window.electron.bootstrap.id === "enrollment") {
  render(() => <Enrollment api={api} version={version} />, root)
} else {
  startDesktopMenu(api)
  render(() => <DesktopApp api={api} version={version} />, root)
  void initializeSentry(version)
}
