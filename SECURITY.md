# Security Policy

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories on `gokulgawande/codewinnow` or by emailing `gokulgawande.tech@gmail.com`. Do not open public issues for undisclosed vulnerabilities.

## Scope & Defensive Controls

CodeWinnow is a local-first CLI. It applies mandatory sensitive-path exclusions (`.env`, private keys, SSH keys, cloud credential files) and best-effort in-memory regex redaction for recognizable secret patterns. Heuristic redaction is **not** guaranteed to catch every secret format or custom credential; always review generated context packets and manifests before sharing proprietary code externally.
