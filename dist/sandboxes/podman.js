/**
 * Podman sandbox provider — creates Podman containers with bind-mounts.
 *
 * Usage:
 *   import { podman } from "sandcastle/sandboxes/podman";
 *   await run({ agent: claudeCode("claude-opus-4-6"), sandbox: podman() });
 */
import { execFile, execFileSync, spawn, } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { createBindMountSandboxProvider, } from "../SandboxProvider.js";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { SANDBOX_REPO_DIR } from "../SandboxFactory.js";
/**
 * Create a Podman sandbox provider.
 *
 * The returned provider creates Podman containers with bind-mounts
 * for the worktree and git directories. Calls the `podman` binary
 * on PATH directly. On macOS/Windows, verifies that a Podman Machine
 * is running before container creation.
 */
export const podman = (options) => {
    const configuredImageName = options?.imageName;
    const selinuxLabel = options?.selinuxLabel ?? "z";
    const userns = options?.userns ?? "keep-id";
    const userMounts = options?.mounts ? resolveUserMounts(options.mounts) : [];
    return createBindMountSandboxProvider({
        name: "podman",
        env: options?.env,
        create: async (createOptions) => {
            const containerName = `sandcastle-${randomUUID()}`;
            const worktreePath = createOptions.mounts.find((m) => m.hostPath === createOptions.worktreePath)?.sandboxPath ?? "/home/agent/workspace";
            // Build volume mount strings with optional SELinux label (internal + user mounts)
            const allMounts = [...createOptions.mounts, ...userMounts];
            const volumeMounts = allMounts.map((m) => formatVolumeMount(m, selinuxLabel));
            // Resolve image name
            const imageName = configuredImageName ?? defaultImageName(createOptions.hostRepoPath);
            // Pre-flight: check Podman Machine on macOS/Windows
            if (process.platform === "darwin" || process.platform === "win32") {
                await checkPodmanMachine();
            }
            // Pre-flight: verify image exists locally
            await checkImageExists(imageName);
            const hostUid = process.getuid?.() ?? 1000;
            const hostGid = process.getgid?.() ?? 1000;
            const env = { ...createOptions.env, HOME: "/home/agent" };
            const envArgs = Object.entries(env).flatMap(([key, value]) => [
                "-e",
                `${key}=${value}`,
            ]);
            const volumeArgs = volumeMounts.flatMap((v) => ["-v", v]);
            const usernsArgs = userns ? [`--userns=${userns}`] : [];
            const networks = options?.network
                ? Array.isArray(options.network)
                    ? options.network
                    : [options.network]
                : [];
            const networkArgs = networks.flatMap((n) => ["--network", n]);
            // Start container via podman run
            await new Promise((resolve, reject) => {
                execFile("podman", [
                    "run",
                    "-d",
                    "--name",
                    containerName,
                    "--user",
                    `${hostUid}:${hostGid}`,
                    ...usernsArgs,
                    ...networkArgs,
                    "-w",
                    worktreePath,
                    ...envArgs,
                    ...volumeArgs,
                    "--entrypoint",
                    "sleep",
                    imageName,
                    "infinity",
                ], (error) => {
                    if (error) {
                        reject(new Error(`podman run failed: ${error.message}`));
                    }
                    else {
                        resolve();
                    }
                });
            });
            // Set up signal handlers for cleanup
            const onExit = () => {
                try {
                    execFileSync("podman", ["rm", "-f", containerName], {
                        stdio: "ignore",
                        timeout: 5000,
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
                            const proc = spawn("podman", args, {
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
                                reject(new Error(`podman exec failed: ${error.message}`));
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
                        execFile("podman", args, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
                            if (error && error.code === undefined) {
                                reject(new Error(`podman exec failed: ${error.message}`));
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
                        const podmanArgs = ["exec"];
                        // Allocate a pseudo-terminal when stdin looks like a TTY
                        if ("isTTY" in opts.stdin &&
                            opts.stdin.isTTY) {
                            podmanArgs.push("-it");
                        }
                        else {
                            podmanArgs.push("-i");
                        }
                        if (opts.cwd)
                            podmanArgs.push("-w", opts.cwd);
                        podmanArgs.push(containerName, ...args);
                        const proc = spawn("podman", podmanArgs, {
                            stdio: [opts.stdin, opts.stdout, opts.stderr],
                        });
                        proc.on("error", (error) => {
                            reject(new Error(`podman exec failed: ${error.message}`));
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
                    await new Promise((resolve, reject) => {
                        execFile("podman", ["rm", "-f", containerName], (error) => {
                            if (error) {
                                reject(new Error(`podman rm failed: ${error.message}`));
                            }
                            else {
                                resolve();
                            }
                        });
                    });
                },
            };
            return handle;
        },
    });
};
/**
 * Derive the default Podman image name from the repo directory.
 * Returns `sandcastle:<dir-name>` where dir-name is the last path segment,
 * lowercased and sanitized for image tag rules.
 */
export const defaultImageName = (repoDir) => {
    const dirName = repoDir.replace(/\/+$/, "").split("/").pop() || "local";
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
const checkImageExists = (imageName) => new Promise((resolve, reject) => {
    execFile("podman", ["image", "inspect", imageName], (error) => {
        if (error) {
            reject(new Error(`Image '${imageName}' not found locally. Build it first with 'podman build -t ${imageName} .'`));
        }
        else {
            resolve();
        }
    });
});
const podmanMachineError = () => new Error("Podman Machine is not running. Run 'podman machine init && podman machine start' first.");
const checkPodmanMachine = () => new Promise((resolve, reject) => {
    execFile("podman", ["machine", "list", "--format", "json"], (error, stdout) => {
        if (error) {
            reject(podmanMachineError());
            return;
        }
        try {
            const machines = JSON.parse(stdout.toString());
            if (machines.some((m) => m.Running)) {
                resolve();
            }
            else {
                reject(podmanMachineError());
            }
        }
        catch {
            reject(podmanMachineError());
        }
    });
});
const formatVolumeMount = (mount, selinuxLabel) => {
    const base = `${mount.hostPath}:${mount.sandboxPath}`;
    const options = [mount.readonly ? "ro" : undefined, selinuxLabel || undefined]
        .filter((option) => option !== undefined)
        .join(",");
    return options ? `${base}:${options}` : base;
};
//# sourceMappingURL=podman.js.map