# Historical demo-tab source snapshots

The files in this directory are retained for historical/reference context only. They predate the current Automation Project seed layout and are **not** the source loaded by the public demo or examples to copy for new authoring.

One deliberate safety change to this snapshot keeps password generation in `lib.mjs` consistent with the current seeder. New demo accounts use Node’s `crypto.randomBytes`.

Current seeded Automation Project source lives under:

```text
demo/seed/projects/
```

Current demo metadata/manifests live under:

```text
demo/seed/tabs/
```

For the supported authoring model, see `docs/architecture/AUTOMATION_PROJECTS.md` and `docs/reference/automations.md`.
