# Security Policy

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on `gokulgawande/codewinnow` or by emailing `gokulgawande.tech@gmail.com`. Do not open public issues for undisclosed vulnerabilities.

## Scope & Defensive Controls

## Scope & Defensive Controls

CodeWinnow is a local-first CLI and library. It applies:

- **Mandatory sensitive-path exclusions:** Blocks `.env`, private keys, SSH keys, and cloud credential files on both the candidate path and its `realpath`-resolved target (so in-root symlink aliases to sensitive files are excluded in `getFiles` and `readFiles` with reason `sensitive-file`, without reading target contents).
- **Per-file size limits in library reads:** Exported `readFiles` / `readFileInfo` enforce the same 10 MB default per-file cap as `getFiles` for string paths, skipping oversized files with reason `file-too-large`.
- **Root-confined repository config `manifest` paths:** A `manifest` setting loaded from a repository's `.codewinnowrc` / `.codewinnow.json` is resolved against the target repository root and rejected if it is absolute, home-relative (`~`), escapes the root via `..`, or traverses/targets a symlink escaping the root (or a symlinked manifest file itself). Explicit CLI `--manifest` paths remain user-controlled.
- **No writes in `--dry-run`:** `--dry-run` never writes a manifest file, regardless of whether `manifest` was set via repository config or `--manifest`.
- **Best-effort content redaction:** In-memory regex redaction covers recognizable secret patterns. Heuristic redaction is **not** guaranteed to catch every secret format or custom credential; always review generated context packets and manifests before sharing proprietary code externally.
