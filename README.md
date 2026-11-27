# sharingan

A browser extension that saves the current tab as numbered **steps**: the page
and every frame inside it, with what you typed or picked kept in the HTML.
Useful for recording a multi-step flow in a web app to work on it offline.

## 📦 Installation Instructions (Developer Mode)

### 🧭 Chrome & Chromium-based Browsers (Brave, Edge, Opera)

1. Open your browser and go to `chrome://extensions`
2. Enable **Developer mode** (toggle in the top-right corner)
3. Click **Load unpacked**
4. Select the folder where you downloaded and unzipped the extension files
5. The extension will now appear in your extensions list and be active

### 🦊 Firefox

1. Open Firefox and go to `about:debugging#/runtime/this-firefox`
2. Click **Load Temporary Add-on**
3. Select the `manifest.json` file from your extension folder
4. The extension will be loaded temporarily and will work until the browser is closed

> 💡 Tip: After making changes to the extension files, click the **refresh icon** next to your extension to reload it.

---

## 🚀 How to Use

1. Click the **Extensions** icon in your browser toolbar
2. Pin **sharingan** for quick access
3. Click the **sharingan** icon to open the popup
4. Optionally set the **session folder** and a **note** for the next step
5. Either:
   - click **● Record** (or press **Alt+Shift+R**) and go through the flow:
     every click, Enter or Escape saves a step. Click **■ Stop recording**
     (or Alt+Shift+R again) at the end; or
   - click **Sharingan!** (or press **Alt+Shift+S**) after each step yourself.

Each step is saved into `Downloads/sharingan/<session>/`:

```
01-<page title>.html                  the page
02-<page title>.html
02-frame-pf_-pfo-folder-lov.html      a frame that was open (popup, list, document…)
steps.txt                             every step: URL, note, what was done, files
steps.json                            the same, with full details of each action
```

and, when recording stops, **`Downloads/sharingan/<session>.zip`** with all of
the above in a `<session>/` folder, ready to share. Turn this off with **Zip
the session when recording stops**. The files are still saved one by one as
you go, so a crash mid-flow loses nothing; **Download steps** writes
steps.txt, steps.json and the zip again at any time.

### Recording

- **A step is the page just before the action**: the frame you clicked in is
  saved at the moment of the click, before the page reacts, and the other
  frames right after. What the click led to is the next step. Stopping
  saves the page as it is then, so N actions give N+1 steps.
- **The element acted on is marked** `data-sharingan-target` in the saved
  HTML: search for it to find what was clicked.
- **steps.txt / steps.json say what was done**: the action (click, Enter,
  Escape), the element's text, label, attributes, position and frame, and
  selectors to find it again, each with how many elements it matches
  (unique ones first, framework ids like `j_idt45` left out, patterns like
  `td[id^="row_name-"]` for numbered rows). The mouse position is in
  steps.json.
- **Typing is not a step**: clicking into a text field saves nothing, and
  what was typed is logged once, with the next step ("changed: …"). So are
  selects and checkboxes. Password values are never logged, only that the
  field was filled.
- Pages loaded in the recorded tab, its frames, and windows it opens
  (popups, `target=_blank`) are recorded too. The toolbar icon shows **REC**.
- **Alt+Shift+S while recording** saves a step without clicking, and marks
  the element under the mouse: for hover menus, which close when you click
  the toolbar. Shortcuts can be changed in the browser's extension shortcut
  settings.
- Steps are numbered with two digits: past 99 they get three
  (`100-…`), which `NN-*.html` patterns will miss. Start a **New session**
  for long flows.

### Saved pages

- **Frames are saved too**, each as its own file (named after the frame's name
  and address). Empty frames (`about:blank`) and "Loading…" placeholders
  are skipped. In the page file each `<iframe>` gets `data-sharingan-src` with the address it actually showed.
- **Form state is kept**: typed text, checkboxes, selected options and
  textarea text are written into the HTML. "Save Page As" loses these.
  Password fields are never saved.
- **Stylesheets are embedded** (option, on by default): each `<link>` and
  `<style>` becomes a `<style>` with the rules the page loaded, `@import`s
  expanded and `url(...)` made absolute, so the file displays without the
  site. Sheets from other sites are fetched by the extension; if that fails
  the `<link>` is kept and the popup says so. Images are not embedded.
- Each file starts with a comment: step number, time, URL, frame name, action and note.
- The step counter and log survive closing the popup, even if it closes
  mid-capture (the step number is claimed before any file is saved).
  **New session** starts again from step 01 in a new folder.
- For the zip, the extension keeps a copy of the session's files in its own
  storage (it cannot read back what it downloaded). **New session** deletes
  the copies of earlier sessions.

> 📁 Files go to your default downloads folder, without a save dialog.

---

## 🛠️ Troubleshooting

- **Button not working?** Make sure the tab you're trying to copy is fully loaded.
- **Firefox: nothing is captured?** Allow the add-on to access websites (it asks on the first click, or about:addons → Sharingan → Permissions).
- **File not downloading?** Check your browser's download permissions or try reloading the extension.
- **Firefox before 121:** steps are saved from the popup, but **Record** is not
  available (that Firefox does not start the background script).
- **Firefox users:** Remember that the extension is temporary and will disappear after restarting the browser.

---

> 💡 Pro Tip: As you are clicking the button to perform the copy, yell **Sharingan** for extra effect!

---

## 📄 License

MIT License — feel free to use, modify, and share.
