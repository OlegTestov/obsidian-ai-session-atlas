# Legacy writer fixtures

Unmodified `atlas/db.py`, `index.py`, `store.py` (and the 2.4.2 `search_rows.py`) from source commits
2.4.1 (`8e51ff0`) and 2.4.2 (`f53f13e`). Tests overlay the historical writer modules on
the archived 2.23.3 package in a temporary directory and run them in a separate process.
The archive supplies compatible parser, config and path helpers. The current writer runs
in the test process and opens the same catalog. The tests use isolated data and stand-ins.

`v14.zip` preserves the registry, schema and writer modules from the 2.17.0 release (`207e5cf`).
The three `agent_{claude,codex,opencode}.py` adapters are pinned to 2.23.2 (`5a06c1b`), whose adapters
were used in the test overlay before S1 changed the registration API.
Tests open both schema versions in either order and cover incremental indexing, rebuilds and fork intents.


`catalog-2.23.3.zip` contains the unmodified `atlas/` tree from `777b4e9`. The catalog equivalence
test runs this complete Python tree in a separate process, including its original parsers, and
compares its output with the current tree. To regenerate it, run

```sh
git archive --format=zip --output=tests/fixtures/legacy-writers/catalog-2.23.3.zip 777b4e9 atlas
```

`plugin-2.23.3.zip` contains the rest of the unmodified source needed to build that release.
The Node upgrade tests extract both archives and build against the installed npm dependencies.
To regenerate the plugin archive, run

```sh
git archive --format=zip --output=tests/fixtures/legacy-writers/plugin-2.23.3.zip \
  777b4e9 esbuild.config.mjs manifest.json obsidian-plugin web tools/agent_registry.mjs
```
