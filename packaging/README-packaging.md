# Orbit Browser — Packaging

Windows packaging for the Orbit Browser desktop app (`../app/main.py`, PyQt6):
a PyInstaller **onedir, windowed** build wrapped in a professional
**Inno Setup 6** installer, plus a GitHub Actions workflow that builds both.

## Files

| File | Purpose |
| --- | --- |
| `requirements.txt` | `PyQt6` (runtime) + `PyInstaller` (build-only) |
| `build.ps1` | Creates `packaging\.venv`, installs deps, builds `dist\OrbitBrowser\OrbitBrowser.exe`; `-Installer` also compiles the installer |
| `installer.iss` | Inno Setup 6 script → `dist\installer\OrbitBrowser-Setup-<version>.exe` |
| `github-workflow-build.yml` | Copy to `.github/workflows/build.yml` in the repo |

## Build locally (Windows)

Prerequisites: Python 3.11+ (python.org, with the `py` launcher) and, for the
installer, [Inno Setup 6](https://jrsoftware.org/isinfo.php).

```powershell
cd packaging
powershell -ExecutionPolicy Bypass -File .\build.ps1              # exe only
powershell -ExecutionPolicy Bypass -File .\build.ps1 -Installer   # exe + installer
powershell -ExecutionPolicy Bypass -File .\build.ps1 -Version 1.2.0 -Installer
```

Output:

- `packaging\dist\OrbitBrowser\OrbitBrowser.exe` (+ `_internal\` support files — ship the whole folder)
- `packaging\dist\installer\OrbitBrowser-Setup-<version>.exe`

The build bundles `orbit.png`, `orbit.ico`, `ad.mp4`, `tutorial.mp4` and the
`extensions\` folder from `..\app` **when they exist** (currently `orbit.png`,
`orbit.ico`, `tutorial.mp4` and `extensions\orbit-tools` are present; there is
no `ad.mp4` yet — drop one into `app\` and it is picked up automatically).
The browser engine is **not** bundled; the app downloads it on first run.

## Versioning

One source of truth, in priority order:

1. `build.ps1 -Version x.y.z` (or the Git tag in CI, see below)
2. `APP_VERSION = "x.y.z"` in `app/main.py`, if defined
3. Fallback placeholder `1.0.0`

`main.py` currently defines `APP_VERSION = "1.0.0"`, so a plain
`build.ps1` run stamps `1.0.0` into the exe file-properties and the
installer (via `ISCC /DAppVersion=<version>`) automatically. Bump
`APP_VERSION` in `main.py` for each release; `-Version` and CI tags only
override it when explicitly given.

## Installer behaviour

- Installs to `C:\Program Files\Orbit Browser` (64-bit, admin install),
  modern wizard, LZMA2 solid compression.
- Optional **Desktop shortcut** (off by default) and **Start Menu shortcut**
  (on by default) toggles; shortcuts carry
  `AppUserModelID = com.orbitbrowser.app` for correct taskbar grouping.
- **Run Orbit Browser after install** checkbox on the final page.
- Asks to close a running Orbit Browser before install/uninstall
  (`CloseApplications`), standard uninstaller in Apps & Features.
- `AppId` is fixed — keep it unchanged so upgrades replace the old version.

## GitHub Actions

Copy `github-workflow-build.yml` to `.github/workflows/build.yml`
(repo root must contain `app\` and `packaging\`). It runs on
`windows-latest` for pushes to `main`, manual dispatch, and `v*` tags:

- builds the exe with `build.ps1` and the installer with Inno Setup,
- uploads `OrbitBrowser-<version>-windows` artifact (setup exe + portable zip),
- on a tag like `v1.2.0`, also publishes a GitHub Release with both files
  (tag version wins over `APP_VERSION`).

Release flow: bump `APP_VERSION` in `main.py`, commit, then
`git tag v1.2.0 && git push origin v1.2.0`.

## Known caveats (read before public release)

1. **Data location.** `main.py` already separates program resources from user
   data: bundled files are read via `sys._MEIPASS` (the `_internal\` folder in
   this onedir build — which is why `build.ps1` adds data files at `.` and
   `extensions\`), while `data.json`, `profiles\`, `engine\` and `cache\` live
   in `%APPDATA%\Orbit Browser`. Installing into `Program Files` is therefore
   safe for standard users, and uninstalling/upgrading never touches profiles.
2. **Unsigned binaries.** Neither the exe nor the installer is code-signed, so
   Windows SmartScreen will warn on first download/run. Signing needs a code
   signing certificate and a `SignTool` step in `build.ps1` / `installer.iss`.
3. `installer.iss` uses `..\app\orbit.ico` as the setup icon — keep that file
   in the repo or the installer compile fails.
