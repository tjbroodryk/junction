/**
 * The console's shared components.
 *
 * A "just-in-time" package: these exports point at TypeScript source rather
 * than a build, and the app's bundler compiles them. That is what makes
 * editing a component here show up in the dev server without a watch build in
 * between — and it is why `build` in this package is a typecheck rather than
 * an emit.
 */
export { Button, type ButtonProps, type ButtonTone } from './button.js';
export { StatusBadge } from './status-badge.js';
export { Panel, type PanelProps } from './panel.js';
