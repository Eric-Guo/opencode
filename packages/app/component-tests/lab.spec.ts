import { expect, test } from "../../lab/playwright/test"

const docks = "../../app/src/session/composer/composer-docks.lab.tsx"

const touch = "../../app/src/composer/composer-touch.lab.tsx"

test("opens a page from the standalone Lab and previews its states", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams([["fixture", docks], ["fixture", touch]])}`)
  await expect(page.getByRole("tree")).toBeVisible({ timeout: 30_000 })
  await page.getByRole("button", { name: /Search pages/ }).click()

  const search = page.getByPlaceholder("Search pages")

  await search.fill("Composer docks")
  await search.press("Enter")
  await page.getByText("Queue Three", { exact: true }).click()
  await expect(page.getByText("Rename the Alpha export", { exact: true })).toBeVisible()
})

test("edits a page's state argument from the inspector", async ({ page }) => {
  await page.goto(`/?${new URLSearchParams({ fixture: touch, page: touch })}`)
  await page
    .getByRole("region", { name: "lab controls" })
    .getByRole("button", { name: "state", exact: true })
    .click()
  await page.getByRole("menuitemradio", { name: "shell", exact: true }).click()
  await expect(page.getByLabel("Composer state", { exact: true })).toHaveValue("shell")
})
