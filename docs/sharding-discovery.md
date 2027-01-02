# sb test target discovery

See also [testing.md](testing.md).

## Presets

Presets use the workspace root, not `--cwd`:

| Runtime | Patterns | Default excludes |
|---|---|---|
| `node` (and aliases `nodejs`, `node20`, `node22`, `node24`) | `**/*.test.{js,mjs,cjs}`, `**/*.spec.{js,mjs,cjs}` | `node_modules`, `.git`, `dist`, `build`, `coverage` |
| `python` (and `python3`, `python312`, `python313`, `python314`) | `**/test_*.py`, `**/*_test.py` | `.git`, `.venv`, `venv`, `__pycache__`, `.tox`, `node_modules` |

Other runtimes have no preset. Pass `--files GLOB` or use `--no-targets`. `--files` replaces the preset and can be repeated. Paths must be relative and must not contain `..`. Symlinked directories are not followed. Results are deduplicated and sorted in byte order.

## Glob syntax

Supported: `*` (any characters except `/`), `**` (zero or more directories), `?` (one character except `/`), `{a,b}` alternatives without nesting, and literal paths. `[]` classes, extglobs, and brace ranges are treated as literal text.

If no targets match, the command exits 2 with `NO_TEST_TARGETS`.

## Sharding

Targets are sorted, then target at index `i` goes to shard `i % N`. Empty shards are skipped unless `--no-targets` is set. `--shards N` ranges 1-64, or `auto`. `auto` picks from CPU and memory. `--max-parallel N` caps concurrent shard runs.