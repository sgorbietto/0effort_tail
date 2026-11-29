# Spike: `--resume` after a restore under another path

Date: 2026-11-07 · Claude Code 2.1.248 · Windows 11

1. Session in `A/` (`claude -p`), project dir `C--…-spike-A`.
2. Copied `A/` to `B dir è/` and the project dir, unchanged, to the slug of the new path
   (`C--…-spike-B-dir--`: every non `[A-Za-z0-9]` character, `è` included, becomes `-`).
3. `claude -p --resume <id>` inside `B dir è/` resumed the session and appended to the copied transcript
   (B: 14 → 22 lines; A untouched). Claude created no other project dir, so the slug rule is right.

Result: no `cwd` rewrite needed. Task 10 does **not** add `rewriteCwd`.
