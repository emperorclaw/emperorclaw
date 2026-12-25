/** A company token as the settings pages show it (lib/company-token-list.ts). */
export type SettingsToken = {
    id: string;
    name: string;
    scope: string;
    createdAt: string;
    lastUsedAt: string | null;
    expiresAt: string;
    agentId?: string | null;
    agentName?: string | null;
    /** Its agent was removed: the token no longer works. */
    agentRemoved?: boolean;
    createdBy?: string | null;
    callbackUrlHint?: string | null;
    includePrivateChats?: boolean;
    includeAgentThoughts?: boolean;
};
