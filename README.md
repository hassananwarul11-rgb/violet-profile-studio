# Violet Profile Studio

A Windows desktop application for managing separate browser profiles,
groups, tags, proxies, extensions and team workspaces.

## Features

- Separate browser profiles with per-profile settings
- Profile groups, tags and recycle bin
- Proxy resources and extension assignment
- Team workspaces and plan limits
- Automatic app update checks
- Browser engine downloaded on first use
- User data stored in `%APPDATA%\Orbit Browser`
- Installed to `C:\Program Files\Orbit Browser`

## Build

Windows builds run in GitHub Actions. Locally on Windows:

```powershell
powershell -ExecutionPolicy Bypass -File packaging\build.ps1
```

The build produces the application executable and, when Inno Setup 6 is
available, a professional `OrbitBrowser-Setup.exe` installer.

## License

MIT. See [LICENSE](LICENSE).

## Code signing policy

Windows release artifacts are built from this public repository by GitHub
Actions. Only artifacts built by the tagged release workflow are submitted
for signing; locally built binaries are never signed.

Free code signing provided by SignPath.io, certificate by SignPath Foundation
