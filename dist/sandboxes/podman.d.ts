/**
 * Podman sandbox provider — creates Podman containers with bind-mounts.
 *
 * Usage:
 *   import { podman } from "sandcastle/sandboxes/podman";
 *   await run({ agent: claudeCode("claude-opus-4-6"), sandbox: podman() });
 */
import { type SandboxProvider } from "../SandboxProvider.js";
import type { MountConfig } from "../MountConfig.js";
export interface PodmanOptions {
    /** Podman image name (default: derived from repo directory name). */
    readonly imageName?: string;
    /**
     * SELinux volume label suffix applied to bind mounts.
     *
     * - `"z"` — shared label (default). No-op on non-SELinux systems.
     * - `"Z"` — private label; only this container can access the mount.
     * - `false` — disable labeling entirely.
     */
    readonly selinuxLabel?: "z" | "Z" | false;
    /**
     * User namespace mode for rootless Podman.
     *
     * - `"keep-id"` (default) — maps host UID 1:1 into the container,
     *   so bind-mounted files have correct ownership. Required for rootless Podman.
     * - `false` — disable; use for rootful Podman setups.
     */
    readonly userns?: "keep-id" | false;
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
     * Podman network(s) to attach the container to.
     *
     * - `"my-network"` → `--network my-network`
     * - `["net1", "net2"]` → `--network net1 --network net2`
     *
     * When omitted, Podman's default network is used.
     */
    readonly network?: string | readonly string[];
}
/**
 * Create a Podman sandbox provider.
 *
 * The returned provider creates Podman containers with bind-mounts
 * for the worktree and git directories. Calls the `podman` binary
 * on PATH directly. On macOS/Windows, verifies that a Podman Machine
 * is running before container creation.
 */
export declare const podman: (options?: PodmanOptions | undefined) => SandboxProvider;
/**
 * Derive the default Podman image name from the repo directory.
 * Returns `sandcastle:<dir-name>` where dir-name is the last path segment,
 * lowercased and sanitized for image tag rules.
 */
export declare const defaultImageName: (repoDir: string) => string;
//# sourceMappingURL=podman.d.ts.map