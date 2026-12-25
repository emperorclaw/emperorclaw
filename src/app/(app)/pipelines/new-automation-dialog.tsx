"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, WIDE_DIALOG } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";

type ListOption = { key: string; name: string; pluralName: string; dates: { key: string; label: string }[]; stages: { value: string; label: string }[] };
type Options = {
    lists: ListOption[];
    types: { key: string; name: string; pluralName: string; named: boolean }[];
    areas: { id: string; name: string }[];
    people: { type: "user" | "agent"; id: string; name: string }[];
    areaRequired: boolean;
};
/** "Client" reads "client" inside a sentence; names like "CRM lead" stay as they are. */
const inSentence = (word: string) => /^[A-Z][^A-Z]*$/.test(word) ? word.toLowerCase() : word;
const DAYS = ["1", "2", "3", "4", "5", "6", "0"] as const;

/** When something happens, someone gets a task. One sentence, no steps to design. */
export function NewAutomationDialog({ onClose }: { onClose: () => void }) {
    const t = useTranslations("pipelines.new");
    const tTypes = useTranslations("settings.areas.builtIn");
    const tc = useTranslations("common");
    const router = useRouter();
    const [options, setOptions] = useState<Options | null>(null);
    const [busy, setBusy] = useState(false);
    const [when, setWhen] = useState<"schedule" | "date" | "record">("schedule");
    const [every, setEvery] = useState<"day" | "week" | "month">("week");
    const [weekday, setWeekday] = useState<string>("1");
    const [monthDay, setMonthDay] = useState("1");
    const [time, setTime] = useState("09:00");
    const [each, setEach] = useState("");
    const [list, setList] = useState("");
    const [field, setField] = useState("");
    const [days, setDays] = useState("30");
    const [stage, setStage] = useState("");
    const [who, setWho] = useState("");
    const [area, setArea] = useState("");
    const [name, setName] = useState("");
    const [what, setWhat] = useState("");
    const [askFirst, setAskFirst] = useState(false);

    useEffect(() => {
        fetch("/api/pipelines/rule-options", { cache: "no-store" }).then(async (res) => {
            if (!res.ok) throw new Error();
            setOptions(await res.json());
        }).catch(() => { toast.error(t("loadFailed")); onClose(); });
    }, [onClose, t]);

    const dated = options?.lists.filter((l) => l.dates.length > 0) ?? [];
    const lists = when === "date" ? dated : options?.lists ?? [];
    const chosen = lists.find((l) => l.key === list) ?? lists[0];
    const dateField = chosen?.dates.find((d) => d.key === field) ?? chosen?.dates[0];
    const typeName = (type: Options["types"][number]) => type.named ? type.name : tTypes(`${type.key as "client"}.one`);
    const agentPicked = who.startsWith("agent:");
    const ready = name.trim() && what.trim() && who && (!options?.areaRequired || area) && (when === "schedule" || (chosen && (when !== "date" || dateField)));

    const trigger = () => {
        if (when === "date") return { type: "date", list: chosen?.key, field: dateField?.key, daysBefore: Number(days) || 0 };
        if (when === "record") return { type: "record", list: chosen?.key, ...(stage ? { stage } : {}) };
        const [hour, minute] = time.split(":").map(Number);
        const cron = `${minute} ${hour} ${every === "month" ? monthDay : "*"} * ${every === "week" ? weekday : "*"}`;
        const [kind, key] = [each.slice(0, each.indexOf(":")), each.slice(each.indexOf(":") + 1)];
        return { type: "schedule", cron, ...(each ? { forEach: kind === "list" ? { list: key } : { areaType: key } } : {}) };
    };
    const save = async () => {
        setBusy(true);
        try {
            const [kind, id] = who.split(":");
            const res = await fetch("/api/pipelines", {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: name.trim(), instructions: what.trim(), when: trigger(), ...(kind === "agent" ? { agentId: id, askFirst } : { userId: id }), areaId: area || undefined }),
            });
            const out = await res.json().catch(() => ({}));
            if (!res.ok) { toast.error(out.error ?? t("saveFailed")); return; }
            toast.success(t("created"));
            onClose();
            router.refresh();
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
            <DialogContent className={`max-h-[90dvh] overflow-y-auto ${WIDE_DIALOG}`}>
                <DialogHeader>
                    <DialogTitle>{t("title")}</DialogTitle>
                    <DialogDescription>{t("intro")}</DialogDescription>
                </DialogHeader>
                {!options ? <div className="h-64 animate-pulse rounded-xl bg-muted/40" /> : (
                    <div className="grid gap-5">
                        <fieldset className="grid gap-3">
                            <legend className="mb-1.5 text-sm font-medium">{t("when")}</legend>
                            <Select aria-label={t("when")} value={when} onChange={(e) => { setWhen(e.target.value as typeof when); setList(""); setField(""); setStage(""); }}>
                                <option value="schedule">{t("whenSchedule")}</option>
                                {dated.length > 0 && <option value="date">{t("whenDate")}</option>}
                                {options.lists.length > 0 && <option value="record">{t("whenRecord")}</option>}
                            </Select>
                            {when === "schedule" && (
                                <div className="grid gap-3 sm:grid-cols-3">
                                    <Field id="rule-every" label={t("every")}><Select id="rule-every" value={every} onChange={(e) => setEvery(e.target.value as typeof every)}>
                                        <option value="day">{t("day")}</option><option value="week">{t("week")}</option><option value="month">{t("month")}</option>
                                    </Select></Field>
                                    {every === "week" && <Field id="rule-weekday" label={t("on")}><Select id="rule-weekday" value={weekday} onChange={(e) => setWeekday(e.target.value)}>{DAYS.map((d) => <option key={d} value={d}>{t(`weekdays.${d}`)}</option>)}</Select></Field>}
                                    {every === "month" && <Field id="rule-day" label={t("onDay")}><Select id="rule-day" value={monthDay} onChange={(e) => setMonthDay(e.target.value)}>{Array.from({ length: 28 }, (_, i) => String(i + 1)).map((d) => <option key={d} value={d}>{d}</option>)}</Select></Field>}
                                    <Field id="rule-time" label={t("at")}><Input id="rule-time" type="time" value={time} onChange={(e) => setTime(e.target.value || "09:00")} /></Field>
                                    <div className="sm:col-span-3"><Field id="rule-each" label={t("forEach")}><Select id="rule-each" value={each} onChange={(e) => setEach(e.target.value)}>
                                        <option value="">{t("once")}</option>
                                        {options.types.map((type) => <option key={type.key} value={`type:${type.key}`}>{t("eachOne", { name: inSentence(typeName(type)) })}</option>)}
                                        {options.lists.map((l) => <option key={l.key} value={`list:${l.key}`}>{t("eachRow", { name: inSentence(l.name), list: l.pluralName })}</option>)}
                                    </Select></Field></div>
                                </div>
                            )}
                            {when !== "schedule" && (
                                <div className="grid gap-3 sm:grid-cols-3">
                                    {when === "date" && <Field id="rule-days" label={t("daysBefore")}><Input id="rule-days" type="number" min={0} max={365} value={days} onChange={(e) => setDays(e.target.value)} /></Field>}
                                    <Field id="rule-list" label={t("list")}><Select id="rule-list" value={chosen?.key ?? ""} onChange={(e) => { setList(e.target.value); setField(""); setStage(""); }}>{lists.map((l) => <option key={l.key} value={l.key}>{l.pluralName}</option>)}</Select></Field>
                                    {when === "date" && <Field id="rule-field" label={t("dateField")}><Select id="rule-field" value={dateField?.key ?? ""} onChange={(e) => setField(e.target.value)}>{chosen?.dates.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}</Select></Field>}
                                    {when === "record" && <Field id="rule-stage" label={t("event")}><Select id="rule-stage" value={stage} onChange={(e) => setStage(e.target.value)}><option value="">{t("isAdded")}</option>{chosen?.stages.map((s) => <option key={s.value} value={s.value}>{t("reaches", { stage: s.label })}</option>)}</Select></Field>}
                                </div>
                            )}
                            {options.areas.length > 0 && <Field id="rule-area" label={t("only")}><Select id="rule-area" value={area} onChange={(e) => setArea(e.target.value)}>
                                <option value="">{options.areaRequired ? t("choose") : t("all")}</option>
                                {options.areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                            </Select></Field>}
                        </fieldset>
                        <div className="grid gap-5 sm:grid-cols-2 sm:gap-3">
                            <Field id="rule-who" label={t("who")}><Select id="rule-who" value={who} onChange={(e) => setWho(e.target.value)}>
                                <option value="">{t("choose")}</option>
                                {options.people.map((p) => <option key={`${p.type}:${p.id}`} value={`${p.type}:${p.id}`}>{p.type === "agent" ? t("agentName", { name: p.name }) : p.name}</option>)}
                            </Select></Field>
                            <Field id="rule-name" label={t("name")}><Input id="rule-name" maxLength={120} value={name} placeholder={t("namePlaceholder")} onChange={(e) => setName(e.target.value)} /></Field>
                        </div>
                        <Field id="rule-what" label={t("what")}><Textarea id="rule-what" rows={3} maxLength={4000} value={what} placeholder={t("whatPlaceholder")} onChange={(e) => setWhat(e.target.value)} /></Field>
                        {agentPicked && <label className="flex items-start gap-2 text-sm"><input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={askFirst} onChange={(e) => setAskFirst(e.target.checked)} /><span>{t("askFirst")}</span></label>}
                    </div>
                )}
                <DialogFooter>
                    <Button variant="ghost" onClick={onClose}>{tc("cancel")}</Button>
                    <Button disabled={busy || !ready} onClick={() => void save()}>{t("create")}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function Field({ id, label, children }: { id: string; label: string; children: React.ReactNode }) {
    return <div className="grid gap-1.5"><Label htmlFor={id}>{label}</Label>{children}</div>;
}
