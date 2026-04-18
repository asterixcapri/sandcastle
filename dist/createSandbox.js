import { NodeContext, NodeFileSystem } from "@effect/platform-node";
import { join } from "node:path";
import { Effect, Layer, Ref } from "effect";
import { ClackDisplay, Display, FileDisplay, SilentDisplay, } from "./Display.js";
import { resolveEnv } from "./EnvResolver.js";
import { mergeProviderEnv } from "./mergeProviderEnv.js";
import { orchestrate } from "./Orchestrator.js";
import { substitutePromptArgs, validateNoBuiltInArgOverride, BUILT_IN_PROMPT_ARG_KEYS, } from "./PromptArgumentSubstitution.js";
import { resolvePrompt } from "./PromptResolver.js";
import { preprocessPrompt } from "./PromptPreprocessor.js";
import { buildLogFilename, printFileDisplayStartup } from "./run.js";
import { withSandboxLifecycle } from "./SandboxLifecycle.js";
import { Sandbox as SandboxTag, SandboxFactory, SANDBOX_REPO_DIR, resolveGitMounts, } from "./SandboxFactory.js";
import { startSandbox } from "./startSandbox.js";
import { syncOut } from "./syncOut.js";
import * as WorktreeManager from "./WorktreeManager.js";
import { copyToWorktree } from "./CopyToWorktree.js";
/**
 * @internal Builds a Sandbox handle with run() and interactive() methods.
 * The close callback controls teardown behavior — top-level createSandbox()
 * cleans up both container and worktree, while worktree-backed sandboxes
 * only tear down the container.
 */
const buildSandboxHandle = (ctx, close) => {
    const { branch, worktreePath, hostRepoDir, sandboxRepoDir, sandboxLayer, providerHandle, applyToHost, } = ctx;
    const sandboxHandle = {
        branch,
        worktreePath: worktreePath,
        run: async (runOptions) => {
            const { agent: provider, prompt, promptFile, maxIterations = 1, } = runOptions;
            const rawPrompt = await Effect.runPromise(resolvePrompt({ prompt, promptFile }).pipe(Effect.provide(NodeContext.layer)));
            const userArgs = runOptions.promptArgs ?? {};
            const currentHostBranch = await Effect.runPromise(WorktreeManager.getCurrentBranch(hostRepoDir));
            const displayRef = Ref.unsafeMake([]);
            const silentDisplayLayer = SilentDisplay.layer(displayRef);
            const resolvedPrompt = await Effect.runPromise(Effect.gen(function* () {
                yield* validateNoBuiltInArgOverride(userArgs);
                const effectiveArgs = {
                    SOURCE_BRANCH: branch,
                    TARGET_BRANCH: currentHostBranch,
                    ...userArgs,
                };
                const builtInArgKeysSet = new Set(BUILT_IN_PROMPT_ARG_KEYS);
                return yield* substitutePromptArgs(rawPrompt, effectiveArgs, builtInArgKeysSet);
            }).pipe(Effect.provide(silentDisplayLayer)));
            const resolvedLogging = runOptions.logging ?? {
                type: "file",
                path: join(hostRepoDir, ".sandcastle", "logs", buildLogFilename(branch, undefined, runOptions.name)),
            };
            const runDisplayLayer = resolvedLogging.type === "file"
                ? (() => {
                    printFileDisplayStartup({
                        logPath: resolvedLogging.path,
                        agentName: runOptions.name,
                        branch,
                    });
                    return Layer.provide(FileDisplay.layer(resolvedLogging.path), NodeFileSystem.layer);
                })()
                : silentDisplayLayer;
            const reuseFactoryLayer = Layer.succeed(SandboxFactory, {
                withSandbox: (makeEffect) => makeEffect({
                    hostWorktreePath: worktreePath,
                    sandboxRepoPath: sandboxRepoDir,
                    applyToHost,
                }).pipe(Effect.provide(sandboxLayer), Effect.map((value) => ({
                    value,
                    preservedWorktreePath: undefined,
                }))),
            });
            const runLayer = Layer.merge(reuseFactoryLayer, runDisplayLayer);
            const result = await Effect.runPromise(Effect.gen(function* () {
                const display = yield* Display;
                yield* display.intro(runOptions.name ?? "sandcastle");
                return yield* orchestrate({
                    hostRepoDir,
                    iterations: maxIterations,
                    prompt: resolvedPrompt,
                    branch,
                    provider,
                    completionSignal: runOptions.completionSignal,
                    idleTimeoutSeconds: runOptions.idleTimeoutSeconds,
                    name: runOptions.name,
                });
            }).pipe(Effect.provide(runLayer)));
            return {
                iterationsRun: result.iterationsRun,
                completionSignal: result.completionSignal,
                stdout: result.stdout,
                commits: result.commits,
                logFilePath: resolvedLogging.type === "file" ? resolvedLogging.path : undefined,
            };
        },
        interactive: async (interactiveOptions) => {
            const { agent: provider, prompt, promptFile } = interactiveOptions;
            if (!provider.buildInteractiveArgs) {
                throw new Error(`Agent provider "${provider.name}" does not support buildInteractiveArgs, required for interactive sessions.`);
            }
            if (!providerHandle?.interactiveExec) {
                throw new Error(`Sandbox provider does not support interactiveExec. ` +
                    `The provider must implement the optional interactiveExec method to use interactive().`);
            }
            const interactiveExecFn = providerHandle.interactiveExec.bind(providerHandle);
            const lifecycleResult = await Effect.runPromise(Effect.gen(function* () {
                const rawPrompt = yield* resolvePrompt({ prompt, promptFile });
                const userArgs = interactiveOptions.promptArgs ?? {};
                const currentHostBranch = yield* WorktreeManager.getCurrentBranch(hostRepoDir);
                yield* validateNoBuiltInArgOverride(userArgs);
                const effectiveArgs = {
                    SOURCE_BRANCH: branch,
                    TARGET_BRANCH: currentHostBranch,
                    ...userArgs,
                };
                const builtInArgKeysSet = new Set(BUILT_IN_PROMPT_ARG_KEYS);
                const resolvedPrompt = yield* substitutePromptArgs(rawPrompt, effectiveArgs, builtInArgKeysSet);
                return yield* withSandboxLifecycle({
                    hostRepoDir,
                    sandboxRepoDir,
                    branch,
                    hostWorktreePath: worktreePath,
                    applyToHost,
                }, (ctx) => Effect.gen(function* () {
                    const fullPrompt = yield* preprocessPrompt(resolvedPrompt, ctx.sandbox, ctx.sandboxRepoDir);
                    const interactiveArgs = provider.buildInteractiveArgs({
                        prompt: fullPrompt,
                        dangerouslySkipPermissions: true,
                    });
                    const result = yield* Effect.promise(() => interactiveExecFn(interactiveArgs, {
                        stdin: process.stdin,
                        stdout: process.stdout,
                        stderr: process.stderr,
                        cwd: sandboxRepoDir,
                    }));
                    return result.exitCode;
                }));
            }).pipe(Effect.provide(sandboxLayer), Effect.provide(ClackDisplay.layer), Effect.provide(NodeContext.layer)));
            return {
                commits: lifecycleResult.commits,
                exitCode: lifecycleResult.result,
            };
        },
        close: async () => close(),
        [Symbol.asyncDispose]: async () => {
            await sandboxHandle.close();
        },
    };
    return sandboxHandle;
};
/**
 * @internal Creates a sandbox backed by an existing worktree.
 * Split ownership: close() tears down the container only, leaving the worktree intact.
 * Used by Worktree.createSandbox().
 */
export const createSandboxFromWorktree = async (options) => {
    const { branch, worktreePath, hostRepoDir } = options;
    const isTestMode = !!options._test?.buildSandboxLayer;
    // 1. Copy files if requested (bind-mount only)
    if (options.copyToWorktree &&
        options.copyToWorktree.length > 0 &&
        options.sandbox.tag !== "isolated") {
        await Effect.runPromise(copyToWorktree(options.copyToWorktree, hostRepoDir, worktreePath));
    }
    // 2. Start sandbox via provider or local sandbox layer (test mode)
    let providerHandle;
    let sandboxLayer;
    let sandboxRepoDir;
    const isIsolated = options.sandbox.tag === "isolated";
    if (isTestMode) {
        sandboxLayer = options._test.buildSandboxLayer(worktreePath);
        sandboxRepoDir = worktreePath;
    }
    else {
        const resolvedEnv = await Effect.runPromise(resolveEnv(hostRepoDir).pipe(Effect.provide(NodeContext.layer)));
        const env = mergeProviderEnv({
            resolvedEnv,
            agentProviderEnv: {},
            sandboxProviderEnv: options.sandbox.env,
        });
        const provider = options.sandbox;
        let startEffect;
        if (provider.tag === "isolated") {
            startEffect = startSandbox({
                provider,
                hostRepoDir: worktreePath,
                env,
                copyPaths: options.copyToWorktree,
            });
        }
        else {
            startEffect = resolveGitMounts(join(hostRepoDir, ".git")).pipe(Effect.provide(NodeFileSystem.layer), Effect.catchAll(() => Effect.succeed([])), Effect.flatMap((gitMounts) => startSandbox({
                provider,
                hostRepoDir,
                env,
                worktreeOrRepoPath: worktreePath,
                gitMounts,
                repoDir: SANDBOX_REPO_DIR,
            })));
        }
        const startResult = await Effect.runPromise(startEffect);
        providerHandle = startResult.handle;
        sandboxLayer = startResult.sandboxLayer;
        sandboxRepoDir = startResult.worktreePath;
    }
    // 3. Run onSandboxReady hooks
    if (options.hooks?.onSandboxReady?.length) {
        await Effect.runPromise(Effect.gen(function* () {
            const sandbox = yield* SandboxTag;
            yield* sandbox.exec(`git config --global --add safe.directory "${sandboxRepoDir}"`);
            yield* Effect.all(options.hooks.onSandboxReady.map((hook) => sandbox.exec(hook.command, {
                cwd: sandboxRepoDir,
                sudo: hook.sudo,
            })), { concurrency: "unbounded" });
        }).pipe(Effect.provide(sandboxLayer)));
    }
    // 4. Build applyToHost callback
    const applyToHost = isIsolated && providerHandle
        ? () => syncOut(worktreePath, providerHandle)
        : () => Effect.void;
    // 5. Build and return sandbox handle — container-only close (worktree owns worktree)
    let closed = false;
    return buildSandboxHandle({
        branch,
        worktreePath,
        hostRepoDir,
        sandboxRepoDir,
        sandboxLayer,
        providerHandle,
        applyToHost,
    }, async () => {
        if (closed)
            return { preservedWorktreePath: undefined };
        closed = true;
        if (providerHandle)
            await providerHandle.close();
        return { preservedWorktreePath: undefined };
    });
};
/**
 * Eagerly creates a git worktree on the provided explicit branch and starts
 * a sandbox with the worktree bind-mounted. Returns a Sandbox handle that
 * can be reused across multiple `run()` calls.
 */
export const createSandbox = async (options) => {
    const hostRepoDir = options._test?.hostRepoDir ?? process.cwd();
    const { branch } = options;
    const isTestMode = !!options._test?.buildSandboxLayer;
    // 1. Prune stale worktrees + create worktree on the explicit branch
    const worktreeInfo = await Effect.runPromise(WorktreeManager.pruneStale(hostRepoDir)
        .pipe(Effect.catchAll(() => Effect.void))
        .pipe(Effect.andThen(WorktreeManager.create(hostRepoDir, {
        branch,
        throwOnDuplicateWorktree: options.throwOnDuplicateWorktree,
    })))
        .pipe(Effect.provide(NodeContext.layer)));
    const worktreePath = worktreeInfo.path;
    // 2. Copy files if requested (bind-mount only; isolated providers handle this in startSandbox)
    if (options.copyToWorktree &&
        options.copyToWorktree.length > 0 &&
        options.sandbox.tag !== "isolated") {
        await Effect.runPromise(copyToWorktree(options.copyToWorktree, hostRepoDir, worktreePath));
    }
    // 3. Start sandbox via provider or local sandbox layer (test mode)
    let providerHandle;
    let sandboxLayer;
    let sandboxRepoDir;
    const isIsolated = options.sandbox.tag === "isolated";
    if (isTestMode) {
        sandboxLayer = options._test.buildSandboxLayer(worktreePath);
        sandboxRepoDir = worktreePath;
    }
    else {
        // Provider mode: delegate to the shared startSandbox helper
        const resolvedEnv = await Effect.runPromise(resolveEnv(hostRepoDir).pipe(Effect.provide(NodeContext.layer)));
        const env = mergeProviderEnv({
            resolvedEnv,
            agentProviderEnv: {},
            sandboxProviderEnv: options.sandbox.env,
        });
        const provider = options.sandbox;
        let startEffect;
        if (provider.tag === "isolated") {
            startEffect = startSandbox({
                provider,
                hostRepoDir: worktreePath,
                env,
                copyPaths: options.copyToWorktree,
            });
        }
        else {
            startEffect = resolveGitMounts(join(hostRepoDir, ".git")).pipe(Effect.provide(NodeFileSystem.layer), Effect.catchAll(() => Effect.succeed([])), Effect.flatMap((gitMounts) => startSandbox({
                provider,
                hostRepoDir,
                env,
                worktreeOrRepoPath: worktreePath,
                gitMounts,
                repoDir: SANDBOX_REPO_DIR,
            })));
        }
        const startResult = await Effect.runPromise(startEffect);
        providerHandle = startResult.handle;
        sandboxLayer = startResult.sandboxLayer;
        sandboxRepoDir = startResult.worktreePath;
    }
    // 4. Run onSandboxReady hooks
    if (options.hooks?.onSandboxReady?.length) {
        await Effect.runPromise(Effect.gen(function* () {
            const sandbox = yield* SandboxTag;
            yield* sandbox.exec(`git config --global --add safe.directory "${sandboxRepoDir}"`);
            yield* Effect.all(options.hooks.onSandboxReady.map((hook) => sandbox.exec(hook.command, {
                cwd: sandboxRepoDir,
                sudo: hook.sudo,
            })), { concurrency: "unbounded" });
        }).pipe(Effect.provide(sandboxLayer)));
    }
    // 5. Build applyToHost callback (once, reused across runs)
    const applyToHost = isIsolated && providerHandle
        ? () => syncOut(worktreePath, providerHandle)
        : () => Effect.void;
    // 6. Set up signal handlers
    let closed = false;
    const forceCleanup = () => {
        console.error(`\nWorktree preserved at ${worktreePath}`);
        console.error(`  To review: cd ${worktreePath}`);
        console.error(`  To clean up: git worktree remove --force ${worktreePath}`);
    };
    const onSignal = () => {
        forceCleanup();
        process.exit(1);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    // 7. Build close function
    const doClose = async () => {
        if (closed)
            return { preservedWorktreePath: undefined };
        closed = true;
        // Close provider handle
        if (providerHandle) {
            await providerHandle.close();
        }
        // Check for uncommitted changes
        const isDirty = await Effect.runPromise(WorktreeManager.hasUncommittedChanges(worktreePath).pipe(Effect.catchAll(() => Effect.succeed(false))));
        if (isDirty) {
            return { preservedWorktreePath: worktreePath };
        }
        // Remove worktree
        await Effect.runPromise(WorktreeManager.remove(worktreePath).pipe(Effect.catchAll(() => Effect.void)));
        return { preservedWorktreePath: undefined };
    };
    // 8. Return the Sandbox handle
    return buildSandboxHandle({
        branch,
        worktreePath,
        hostRepoDir,
        sandboxRepoDir,
        sandboxLayer,
        providerHandle,
        applyToHost,
    }, async () => {
        process.removeListener("SIGINT", onSignal);
        process.removeListener("SIGTERM", onSignal);
        return doClose();
    });
};
//# sourceMappingURL=createSandbox.js.map