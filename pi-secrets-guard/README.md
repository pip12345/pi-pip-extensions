# pi-secrets-guard

Blocks Pi tools from accessing common secret files and project-defined secret paths.

## Behavior

Secrets Guard is enabled by default. It protects direct reads and writes and preflights `ls`, `grep`, and `find` roots for guarded descendants. Existing paths are checked through their canonical locations, and new write paths are checked through the nearest existing parent to prevent symlink bypasses.

Built-in rules cover common files such as `.env`, private keys, cloud credentials, and SSH/GnuPG directories. Safe templates including `.env.example` remain accessible.

## Project rules

Add gitignore-style patterns to a `.secretignore` file at the trusted project's root or in a subdirectory:

```gitignore
private/
credentials.*
!credentials.example.json
```

Rules apply to paths below the directory containing the file. A `!` exception can cancel a rule in the same file, but cannot undo a block from a parent directory's `.secretignore`.

Project rules are ignored until Pi considers the project trusted. Legacy `.gitignore` protection is available but disabled by default because ignored paths often include non-secret caches and build output.

## Bash protection

Bash handling is intentionally best-effort: the default mode scans simple shell path tokens, but it is not a complete shell parser. Set **Bash guard** to `block` when shell access must be disabled entirely, or `off` when another policy owns shell access.

## Settings

Configure under **Secrets Guard** in:

```text
/pip-settings
```

Settings control whether the guard is enabled, which rule sources apply, and Bash handling. When enabled, guarded reads, writes, searches, and the model reminder are always active.
