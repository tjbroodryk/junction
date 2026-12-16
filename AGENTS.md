<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->

# Code

## Name the variant; don't probe for a key

When a value can be one of several shapes, give the union a discriminant
(`kind`, `type`) and `switch` on it. Don't tell the shapes apart by which
keys are present: no `'ids' in target`, no `if (target.ids)` standing in for
"this is the ids variant".

```ts
// No
type Target = { ids: string[] } | { runId: string };
if ('ids' in target) …

// Yes
type Target = { kind: 'ids'; ids: string[] } | { kind: 'run'; runId: string };
switch (target.kind) { case 'ids': …; case 'run': … }
```

A discriminant says which variant you hold, makes the compiler check every
case is handled, and survives a variant growing a field another one has.
A type that already has one (an AI SDK message part's `type`) is narrowed
with it, or with the library's own guard (`isToolUIPart`), not by a field.

A presence check is still right where nothing gives you a discriminant:
data we don't type ourselves (a parsed body, a run's free-form output, a
JSON Schema, a provider's options), or a field genuinely optional on one
shape rather than marking which shape it is.

## Dependencies are required

A class's collaborators are required constructor parameters. No
`@Optional()`, no `| null = null`, no `?` on a dependency, unless running
without it is a real configuration the code supports: the module leaves it
out on purpose in some deployment.

```ts
// No: the module always provides it, and every use now checks for null
constructor(@Optional() @Inject(PostgresColdRunTrees) private readonly cold: PostgresColdRunTrees | null = null) {}
if (!this.cold) return hot;

// Yes
constructor(private readonly cold: PostgresColdRunTrees) {}
```

An optional dependency is a branch at every use and a mode the tests have to
cover. A required one fails at boot, or at the compile, when it isn't wired.
If a deployment needs to turn the feature off, give the dependency an
implementation that does nothing, or a setting it reads (`freezeAfterMs:
null`), instead of leaving it absent.

Tests build the class with everything it needs, through a helper when the
wiring is long (`test/support/stores.ts`), not by leaving parameters out.
