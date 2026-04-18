export type ParsedStreamEvent = {
    type: "text";
    text: string;
} | {
    type: "result";
    result: string;
} | {
    type: "tool_call";
    name: string;
    args: string;
};
/** Options passed to buildPrintCommand and buildInteractiveArgs. */
export interface AgentCommandOptions {
    readonly prompt: string;
    readonly dangerouslySkipPermissions: boolean;
}
export interface AgentProvider {
    readonly name: string;
    /** Environment variables injected by this agent provider. Merged at launch time with env resolver and sandbox provider env. */
    readonly env: Record<string, string>;
    buildPrintCommand(options: AgentCommandOptions): string;
    buildInteractiveArgs?(options: AgentCommandOptions): string[];
    parseStreamLine(line: string): ParsedStreamEvent[];
}
export declare const DEFAULT_MODEL = "claude-opus-4-6";
/** Options for the pi agent provider. */
export interface PiOptions {
    /** Environment variables injected by this agent provider. */
    readonly env?: Record<string, string>;
}
export declare const pi: (model: string, options?: PiOptions | undefined) => AgentProvider;
/** Options for the codex agent provider. */
export interface CodexOptions {
    readonly effort?: "low" | "medium" | "high" | "xhigh";
    /** Environment variables injected by this agent provider. */
    readonly env?: Record<string, string>;
}
export declare const codex: (model: string, options?: CodexOptions | undefined) => AgentProvider;
/** Options for the opencode agent provider. */
export interface OpenCodeOptions {
    /** Environment variables injected by this agent provider. */
    readonly env?: Record<string, string>;
}
export declare const opencode: (model: string, options?: OpenCodeOptions | undefined) => AgentProvider;
export interface ClaudeCodeOptions {
    readonly effort?: "low" | "medium" | "high" | "max";
    /** Environment variables injected by this agent provider. */
    readonly env?: Record<string, string>;
}
export declare const claudeCode: (model: string, options?: ClaudeCodeOptions | undefined) => AgentProvider;
//# sourceMappingURL=AgentProvider.d.ts.map