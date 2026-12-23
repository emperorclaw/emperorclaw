import { sql } from "drizzle-orm";
import { threadMessages } from "@/db/schema";

/** SQL twin of isNoReply (lib/no-reply.ts): rows a person should see. */
export const isShownMessage = sql`${threadMessages.text} !~* '^\\s*\\[no-reply\\]\\s*$'`;
