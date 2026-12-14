/**
 * sysml-v2-lsp — type declarations for `index.cjs`, and the DTO types of the
 * `sysml/model` request and `sysml/status` notification (server/src/model/sysmlModelTypes.ts).
 */

/** Absolute path to the bundled language server entry point. */
export declare const serverPath: string;
/** Absolute path to the bundled worker module (used internally by the server). */
export declare const workerPath: string;
/** Absolute path to the bundled MCP server entry point (stdio transport). */
export declare const mcpServerPath: string;
/** Absolute path to the browser (Web Worker) language server bundle. */
export declare const browserServerPath: string;

export * from './dist/types/sysmlModelTypes';
