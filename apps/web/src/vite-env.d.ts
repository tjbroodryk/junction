/// <reference types="vite/client" />

// CSS is imported for its side effect; the bundler handles it and TypeScript
// only needs to be told the import is legal.
declare module '*.css';
