@AGENTS.md

# Code

## Name the variant; don't probe for a key

When a value can be one of several shapes, give the union a discriminant
(`kind`, `type`) and `switch` on it. Don't tell the shapes apart by which
keys are present: no `'ids' in target`, no `if (target.ids)` standing in for
"this is the ids variant". The rule and its example are in `AGENTS.md`.

## Dependencies are required

A class's collaborators are required constructor parameters: no
`@Optional()`, no `| null = null`, unless running without one is a
configuration the code supports on purpose. To turn a feature off, give it
an implementation that does nothing or a setting it reads, not an absent
dependency. Details in `AGENTS.md`.
