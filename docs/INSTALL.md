# Installing the Lunch Tracker extension

It takes about two minutes. No account, no server needed.

## 1. Get the extension

Use whichever is easiest:

- **From a release:** download `lunch-tracker-extension-<version>.zip` from this repository's **Releases** page.
- **From a Lunch Tracker server's guide page:** the **Download the extension** button (e.g. `https://lunch.example.com/api/lunch/`).
- **From source:** use the `extension/` folder of this repository directly.

## 2. Load it into Chrome

1. **Unzip** the download. You get a folder called `lunch-tracker`.
2. **Move the folder somewhere permanent**, e.g. `Documents/lunch-tracker`. Chrome runs the extension from it, so don't delete it. Keep it at the same path: Chrome ties your history to the folder's location.
3. Open `chrome://extensions`, turn on **Developer mode** (top-right), click **Load unpacked**, and choose the folder.
4. **Pin it:** puzzle-piece icon in the toolbar → pin next to **Lunch Tracker**.

A welcome page opens with the three things to know. The short version: **after you punch in, open HRMS once** (`pathaohr.live/people`). The badge then counts down to 6h 45m, and you're notified when you're eligible.

Chrome may warn about "developer mode extensions" on startup. That's expected for extensions loaded from a folder; keep it enabled.

## Updating

Download the new zip and replace the **contents** of the same folder. Then click the ↻ reload button on Lunch Tracker's card in `chrome://extensions`. Your settings and history are kept.

## Uninstalling

Click **Remove** on the card in `chrome://extensions`, then delete the folder. This also deletes the extension's history in Chrome. Use **Settings → Export as JSON** first if you want a copy.

## Next steps

- **Settings** (⚙ in the popup): notifications, optional **auto clock-in** when you're on the office network, and history.
- **Phone access** (optional): see [SELF_HOSTING.md](SELF_HOSTING.md).
- **How it handles your data:** [PRIVACY.md](PRIVACY.md).
