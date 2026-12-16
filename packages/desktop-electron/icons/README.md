# Electron icons

Keep the generated icons for each channel under `packages/desktop-electron/icons/{dev,beta,prod}`.
The build copies the selected directory to `resources/icons`.

On macOS, use the Big Sur Icon preset in [Image2Icon](https://img2icnsapp.com/) to create `icon.icns`
from `app-icon.png` with the expected padding and shadow. Save it in the channel's icon directory.

Every smaller size in `icon.icns` must be a premultiplied-alpha downsample of its 1024px (`icon_512x512@2x`) image. Image2Icon's
smaller sizes had light, unpremultiplied anti-aliased edges that render as a halo on dark backgrounds, most visibly at the 64px size
macOS uses in System Settings lists. Regenerate them from the 1024px image and resync `dock.png` before committing a new `icon.icns`.

For unpackaged Electron on macOS, `app.dock.setIcon()` should use a PNG. Keep `dock.png` in each channel folder synced with the
extracted `icon_128x128@2x.png` from that channel's `icon.icns` so the dev Dock icon matches the packaged app inset.
