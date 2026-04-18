/**
 * Docker sandbox provider — wraps DockerLifecycle into a SandboxProvider.
 *
 * Usage:
 *   import { docker } from "sandcastle/sandboxes/docker";
 *   await run({ agent: claudeCode("claude-opus-4-6"), sandbox: docker() });
 */
import { type SandboxProvider } from "../SandboxProvider.js";
import type { MountConfig } from "../MountConfig.js";
export interface DockerOptions {
    /** Docker image name (default: derived from repo directory name). */
    readonly imageName?: string;
    /**
     * Additional host directories to bind-mount into the sandbox.
     *
     * Each entry specifies a `hostPath` (tilde-expanded) and `sandboxPath`.
     * If `hostPath` does not exist, sandbox creation fails with a clear error.
     */
    readonly mounts?: readonly MountConfig[];
    /** Environment variables injected by this provider. Merged at launch time with env resolver and agent provider env. */
    readonly env?: Record<string, string>;
    /**
     * Docker network(s) to attach the container to.
     *
     * - `"my-network"` → `--network my-network`
     * - `["net1", "net2"]` → `--network net1 --network net2`
     *
     * When omitted, Docker's default bridge network is used.
     */
    readonly network?: string | readonly string[];
}
/**
 * Create a Docker sandbox provider.
 *
 * The returned provider creates Docker containers with bind-mounts
 * for the worktree and git directories.
 */
export declare const docker: (options?: DockerOptions | undefined) => SandboxProvider;
/**
 * Derive the default Docker image name from the repo directory.
 * Returns `sandcastle:<dir-name>` where dir-name is the last path segment,
 * lowercased and sanitized for Docker image tag rules.
 */
export declare const defaultImageName: (repoDir: string) => string;
//# sourceMappingURL=docker.d.ts.map