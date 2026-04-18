import { Effect } from "effect";
import { CopyToWorktreeTimeoutError } from "./errors.js";
/**
 * Copy files and directories from the host repo root to the worktree root,
 * using `cp -R --reflink=auto` for copy-on-write when the filesystem supports it.
 * Missing paths are silently skipped.
 */
export declare const copyToWorktree: (paths: string[], hostRepoDir: string, worktreePath: string) => Effect.Effect<void, CopyToWorktreeTimeoutError, never>;
//# sourceMappingURL=CopyToWorktree.d.ts.map