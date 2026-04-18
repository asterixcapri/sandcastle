/**
 * Docker sandbox provider — wraps DockerLifecycle into a SandboxProvider.
 *
 * Usage:
 *   import { docker } from "sandcastle/sandboxes/docker";
 *   await run({ agent: claudeCode("claude-opus-4-6"), sandbox: docker() });
 */
import { execFile, execFileSync, spawn, } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { Effect } from "effect";
import { startContainer, removeContainer, chownInContainer, } from "../DockerLifecycle.js";
import { createBindMountSandboxProvider, } from "../SandboxProvider.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { SANDBOX_REPO_DIR } from "../SandboxFactory.js";
/**
 * Create a Docker sandbox provider.
 *
 * The returned provider creates Docker containers with bind-mounts
 * for the worktree and git directories.
 */
export const docker = (options) => {
    const configuredImageName = options?.imageName;
    const userMounts = options?.mounts ? resolveUserMounts(options.mounts) : [];
    return createBindMountSandboxProvider({
        name: "docker",
        env: options?.env,
        create: async (createOptions) => {
            const containerName = `sandcastle-${randomUUID()}`;
            const worktreePath = createOptions.mounts.find((m) => m.hostPath === createOptions.worktreePath)?.sandboxPath ?? "/home/agent/workspace";
            // Build volume mount strings (internal mounts + user-provided mounts)
            const allMounts = [...createOptions.mounts, ...userMounts];
            const volumeMounts = allMounts.map((m) => {
                const base = `${m.hostPath}:${m.sandboxPath}`;
                return m.readonly ? `${base}:ro` : base;
            });
            // Resolve image name
            const imageName = configuredImageName ?? defaultImageName(createOptions.hostRepoPath);
            const hostUid = process.getuid?.() ?? 1000;
            const hostGid = process.getgid?.() ?? 1000;
            // Start container
            await Effect.runPromise(startContainer(containerName, imageName, {
                ...createOptions.env,
                HOME: "/home/agent",
            }, {
                volumeMounts,
                workdir: worktreePath,
                user: `${hostUid}:${hostGid}`,
                network: options?.network,
            }).pipe(Effect.andThen(chownInContainer(containerName, `${hostUid}:${hostGid}`, "/home/agent"))));
            // Set up signal handlers for cleanup
            const onExit = () => {
                try {
                    execFileSync("docker", ["rm", "-f", containerName], {
                        stdio: "ignore",
                    });
                }
                catch {
                    /* best-effort */
                }
            };
            const onSignal = () => {
                onExit();
                process.exit(1);
            };
            process.on("exit", onExit);
            process.on("SIGINT", onSignal);
            process.on("SIGTERM", onSignal);
            const handle = {
                worktreePath,
                exec: (command, opts) => {
                    const effectiveCommand = opts?.sudo ? `sudo ${command}` : command;
                    const args = ["exec"];
                    if (opts?.cwd)
                        args.push("-w", opts.cwd);
                    args.push(containerName, "sh", "-c", effectiveCommand);
                    if (opts?.onLine) {
                        const onLine = opts.onLine;
                        return new Promise((resolve, reject) => {
                            const proc = spawn("docker", args, {
                                stdio: ["ignore", "pipe", "pipe"],
                            });
                            const stdoutChunks = [];
                            const stderrChunks = [];
                            const rl = createInterface({ input: proc.stdout });
                            rl.on("line", (line) => {
                                stdoutChunks.push(line);
                                onLine(line);
                            });
                            proc.stderr.on("data", (chunk) => {
                                stderrChunks.push(chunk.toString());
                            });
                            proc.on("error", (error) => {
                                reject(new Error(`docker exec failed: ${error.message}`));
                            });
                            proc.on("close", (code) => {
                                resolve({
                                    stdout: stdoutChunks.join("\n"),
                                    stderr: stderrChunks.join(""),
                                    exitCode: code ?? 0,
                                });
                            });
                        });
                    }
                    return new Promise((resolve, reject) => {
                        execFile("docker", args, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
                            if (error && error.code === undefined) {
                                reject(new Error(`docker exec failed: ${error.message}`));
                            }
                            else {
                                resolve({
                                    stdout: stdout.toString(),
                                    stderr: stderr.toString(),
                                    exitCode: typeof error?.code === "number" ? error.code : 0,
                                });
                            }
                        });
                    });
                },
                interactiveExec: (args, opts) => {
                    return new Promise((resolve, reject) => {
                        const dockerArgs = ["exec"];
                        // Allocate a pseudo-terminal when stdin looks like a TTY
                        if ("isTTY" in opts.stdin &&
                            opts.stdin.isTTY) {
                            dockerArgs.push("-it");
                        }
                        else {
                            dockerArgs.push("-i");
                        }
                        if (opts.cwd)
                            dockerArgs.push("-w", opts.cwd);
                        dockerArgs.push(containerName, ...args);
                        const proc = spawn("docker", dockerArgs, {
                            stdio: [opts.stdin, opts.stdout, opts.stderr],
                        });
                        proc.on("error", (error) => {
                            reject(new Error(`docker exec failed: ${error.message}`));
                        });
                        proc.on("close", (code) => {
                            resolve({ exitCode: code ?? 0 });
                        });
                    });
                },
                close: async () => {
                    process.removeListener("exit", onExit);
                    process.removeListener("SIGINT", onSignal);
                    process.removeListener("SIGTERM", onSignal);
                    await Effect.runPromise(removeContainer(containerName));
                },
            };
            return handle;
        },
    });
};
/**
 * Derive the default Docker image name from the repo directory.
 * Returns `sandcastle:<dir-name>` where dir-name is the last path segment,
 * lowercased and sanitized for Docker image tag rules.
 */
export const defaultImageName = (repoDir) => {
    const dirName = repoDir.replace(/\/+$/, "").split("/").pop() ?? "local";
    const sanitized = dirName.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
    return `sandcastle:${sanitized}`;
};
const expandTilde = (p) => {
    if (p === "~")
        return homedir();
    if (p.startsWith("~/"))
        return homedir() + p.slice(1);
    return p;
};
const resolveHostPath = (hostPath) => {
    const expanded = expandTilde(hostPath);
    return isAbsolute(expanded) ? expanded : resolve(process.cwd(), expanded);
};
const resolveSandboxPath = (sandboxPath) => isAbsolute(sandboxPath)
    ? sandboxPath
    : resolve(SANDBOX_REPO_DIR, sandboxPath);
const resolveUserMounts = (mounts) => mounts.map((m) => {
    const resolvedHostPath = resolveHostPath(m.hostPath);
    if (!existsSync(resolvedHostPath)) {
        throw new Error(`Mount hostPath does not exist: ${m.hostPath}` +
            (m.hostPath !== resolvedHostPath
                ? ` (resolved to ${resolvedHostPath})`
                : ""));
    }
    return {
        hostPath: resolvedHostPath,
        sandboxPath: resolveSandboxPath(m.sandboxPath),
        ...(m.readonly ? { readonly: true } : {}),
    };
});
//# sourceMappingURL=docker.js.map