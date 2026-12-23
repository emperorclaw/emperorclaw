/**
 * "[no-reply]" is an agent's way to say it read a message and has nothing to
 * add. It is a protocol marker, not something to show a person.
 */
export function isNoReply(text: string | null | undefined): boolean {
    return /^\s*\[no-reply\]\s*$/i.test(text ?? "");
}
