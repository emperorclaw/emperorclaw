import type { ModuleState } from "@/lib/modules";

/**
 * Shared settings destinations. Existing ?tab= links remain valid. A tab with a module hides while that module is off.
 * Labels are the English source copy; the UI shows `settings.sections.<id>` and `settings.items.<item key>`
 * (settingsItemKey) from messages, kept equal to these by tests/unit/i18n-parity.test.ts.
 */
export const SETTINGS_SECTIONS = [
    { id: 'personal', label: 'You', items: [
        { id:'profile', label:'Your profile', description:'Your name and role help agents know who to contact.' },
        { id:'notifications', label:'Notifications', description:'Choose which updates also reach you by email.' },
    ] },
    { id: 'workspace', label: 'Company', items: [
        { id:'general', label:'General', description:'Your company’s name, what every agent should know about it, and your team channel.', admin:true },
        { id:'modules', label:'Modules', description:'Turn parts of EmperorClaw on or off for this company. Data is kept.', admin:true },
        { id:'approvals', label:'Approvals', description:'Who decides what agents ask for, and when an undecided request moves up.', admin:true },
        { id:'direct-chats', label:'Agent chats', description:'Choose whether one-to-one chats with agents are shared or private.', admin:true },
        { id:'routines', label:'Daily review & reminders', description:'When agents review their work each day, and when stalled tasks get a nudge.' },
    ] },
    { id: 'connections', label: 'Connections', items: [
        { id:'apps', label:'Claude, ChatGPT & other apps', description:'Use your company’s agents, tasks and knowledge from the AI app you already have.', admin:true },
        { id:'runtime-hosts', label:'Computers', description:'The computers and servers that run your agents: connect, check and restart.', admin:true },
        { id:'displays', label:'Displays', description:'Connect a physical display to your live agent feed.', admin:true, module:'displays' },
        { id:'tokens', label:'API tokens', description:'Keys that let agents, screens and your own scripts reach Emperor.', admin:true },
    ] },
    { id: 'system', label: 'Installation', items: [
        { id:'updates', label:'Updates', description:'Check and manage the installed version.' },
        { id:'pricing', label:'Model prices', description:'What each model costs. Spend and budgets are estimated from it.', admin:true },
        { id:'instance', label:'Sign-ups & name', description:'Who can create an account here, and what this installation is called.', instanceAdmin:true },
    ] },
] as const;
export type SettingsTab = typeof SETTINGS_SECTIONS[number]['items'][number]['id'];
export type SettingsSectionId = typeof SETTINGS_SECTIONS[number]['id'];

type CamelCase<S extends string> = S extends `${infer Head}-${infer Tail}` ? `${Head}${Capitalize<CamelCase<Tail>>}` : S;
export type SettingsItemKey = CamelCase<SettingsTab>;

/** The message key of a settings tab: "runtime-hosts" → "runtimeHosts". */
export function settingsItemKey(id: SettingsTab): SettingsItemKey {
    return id.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()) as SettingsItemKey;
}
type SettingsAccess = {isAdmin:boolean;instanceAdmin:boolean;modules?:ModuleState|null};
export function settingsSections({isAdmin,instanceAdmin,modules}:SettingsAccess) {
    return SETTINGS_SECTIONS.map(section => ({...section,items:section.items.filter(item => (!('admin' in item) || isAdmin) && (!('instanceAdmin' in item) || instanceAdmin) && (!('module' in item) || !modules || modules[item.module]))})).filter(section => section.items.length);
}
export function resolveSettingsTab(value:string|null, access:SettingsAccess):SettingsTab {
    return settingsSections(access).flatMap(section=>section.items).find(item=>item.id===value)?.id ?? 'profile';
}

/** Old ?tab= links whose page is no longer part of Settings. The settings page redirects them. */
const MOVED_TABS: Record<string, string> = {
    members: '/people',
    // Advanced setup (and the older Agent connections) held the steps for an agent you already run: they are in Add agent.
    advanced: '/agents?connect=1',
    connections: '/agents?connect=1',
};
export function movedSettingsTab(value: string | undefined): string | null {
    return value && Object.hasOwn(MOVED_TABS, value) ? MOVED_TABS[value] : null;
}
