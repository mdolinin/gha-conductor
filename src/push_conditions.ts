import {minimatch} from "minimatch";

export interface PushConditionLists {
    fileChangesMatchAny?: string[];
    commitMessageContainsAny?: string[];
    pusherIsAny?: string[];
}

export interface OnPushTriggerConditions extends PushConditionLists {
    branchMatchesAny: string[];
    anyOf?: PushConditionLists[];
}

export interface PushFacts {
    branch: string;
    pusher: string;
    files: string[];
    messages: string[];
}

export interface PushVerdict {
    fired: boolean;
    reason: string;
}

type ListName = keyof PushConditionLists;

const LIST_ORDER: ListName[] = ["commitMessageContainsAny", "fileChangesMatchAny", "pusherIsAny"];

/** Returns a short description of what matched, or undefined when the list is present and does not match. */
function matchList(name: ListName, list: string[], facts: PushFacts): string | undefined {
    switch (name) {
        case "commitMessageContainsAny":
            return list.some(s => facts.messages.some(m => m.includes(s))) ? "commit message" : undefined;
        case "fileChangesMatchAny":
            return list.some(p => facts.files.some(f => minimatch(f, p, {dot: true}))) ? "file changes" : undefined;
        case "pusherIsAny":
            return list.includes(facts.pusher) ? `pusher ${facts.pusher}` : undefined;
    }
}

/** ANDs the lists present in `lists`; returns the matched descriptions, or the names of the lists that missed. */
function evalLists(lists: PushConditionLists, facts: PushFacts): {matched: string[]; missed: string[]} {
    const matched: string[] = [];
    const missed: string[] = [];
    for (const name of LIST_ORDER) {
        const list = lists[name];
        if (!list) continue;
        const hit = matchList(name, list, facts);
        if (hit) matched.push(hit);
        else missed.push(name);
    }
    return {matched, missed};
}

/** True when the lists carry a pusher or commit message condition, the gate every onPush hook needs. */
function isGated(lists: PushConditionLists): boolean {
    return lists.pusherIsAny !== undefined || lists.commitMessageContainsAny !== undefined;
}

/**
 * False when the hook can't fire for this branch and pusher, whatever the push's files and messages are. It needs
 * no GitHub calls, so a push can drop most hooks before its changes are looked up. True never means it fires.
 */
export function couldFire(conds: OnPushTriggerConditions, branch: string, pusher: string): boolean {
    if (!conds.branchMatchesAny.some(p => minimatch(branch, p, {dot: true}))) {
        return false;
    }
    const pusherOk = (lists: PushConditionLists) => !lists.pusherIsAny || lists.pusherIsAny.includes(pusher);
    if (!pusherOk(conds)) {
        return false;
    }
    return !conds.anyOf || conds.anyOf.length === 0 || conds.anyOf.some(pusherOk);
}

export function evaluatePushConditions(conds: OnPushTriggerConditions, facts: PushFacts): PushVerdict {
    // fail closed even if the schema let it through: branch and file conditions alone never fire a hook
    if (!isGated(conds) && !(conds.anyOf && conds.anyOf.length > 0 && conds.anyOf.every(isGated))) {
        return {fired: false, reason: "no pusher or commit message condition"};
    }
    if (!conds.branchMatchesAny.some(p => minimatch(facts.branch, p, {dot: true}))) {
        return {fired: false, reason: `branchMatchesAny: branch ${facts.branch} matches none of ${conds.branchMatchesAny.join(", ")}`};
    }
    const top = evalLists(conds, facts);
    if (top.missed.length > 0) {
        return {fired: false, reason: `top-level miss: ${top.missed.join(", ")}`};
    }
    if (!conds.anyOf) {
        return {fired: true, reason: [`branch ${facts.branch}`, ...top.matched].join(", ")};
    }
    const misses: string[] = [];
    for (let i = 0; i < conds.anyOf.length; i++) {
        const entry = evalLists(conds.anyOf[i], facts);
        if (entry.matched.length === 0 && entry.missed.length === 0) {
            misses.push(`entry ${i + 1}: no conditions`);
            continue;
        }
        if (entry.missed.length === 0) {
            return {fired: true, reason: `entry ${i + 1}: ${[...top.matched, ...entry.matched].join(", ")}`};
        }
        misses.push(`entry ${i + 1}: ${entry.missed.join(", ")}`);
    }
    return {fired: false, reason: `no anyOf entry matched (${misses.join("; ")})`};
}
