import {describe, expect, test} from "vitest";
import {couldFire, evaluatePushConditions, OnPushTriggerConditions, PushFacts} from "../src/push_conditions.js";

const conds: OnPushTriggerConditions = {
    branchMatchesAny: ["main"],
    anyOf: [
        {commitMessageContainsAny: ["[deploy example-app]"], fileChangesMatchAny: ["apps/example-app/**"]},
        {pusherIsAny: ["release-bot", "release-bot[bot]"]},
    ],
};

function facts(over: Partial<PushFacts> = {}): PushFacts {
    return {branch: "main", pusher: "alice", files: [], messages: [], ...over};
}

const msg = "fix: x [deploy example-app]";
const file = "apps/example-app/main.ts";

describe("evaluatePushConditions", () => {
    test("message match fires; no match does not; wrong case does not", () => {
        const c: OnPushTriggerConditions = {branchMatchesAny: ["main"], anyOf: [{commitMessageContainsAny: ["[deploy example-app]"]}]};
        expect(evaluatePushConditions(c, facts({messages: [msg]})).fired).toBe(true);
        expect(evaluatePushConditions(c, facts({messages: ["nothing"]})).fired).toBe(false);
        expect(evaluatePushConditions(c, facts({messages: ["[DEPLOY example-app]"]})).fired).toBe(false);
    });

    test("marker only in the 2nd of 3 commits fires", () => {
        const c: OnPushTriggerConditions = {branchMatchesAny: ["main"], anyOf: [{commitMessageContainsAny: ["[deploy example-app]"]}]};
        expect(evaluatePushConditions(c, facts({messages: ["a", msg, "c"]})).fired).toBe(true);
    });

    test("pusher-only match fires; different case does not", () => {
        expect(evaluatePushConditions(conds, facts({pusher: "release-bot"})).fired).toBe(true);
        expect(evaluatePushConditions(conds, facts({pusher: "Release-Bot"})).fired).toBe(false);
    });

    test("only the pusher counts: allowed pusher fires, disallowed pusher does not", () => {
        // facts carry no author, so an allowed author cannot help a disallowed pusher
        expect(evaluatePushConditions(conds, facts({pusher: "mallory"})).fired).toBe(false);
        expect(evaluatePushConditions(conds, facts({pusher: "release-bot"})).fired).toBe(true);
    });

    test("bot login with [bot] suffix fires", () => {
        expect(evaluatePushConditions(conds, facts({pusher: "release-bot[bot]"})).fired).toBe(true);
    });

    test("(A AND Z) OR y", () => {
        expect(evaluatePushConditions(conds, facts({messages: [msg], files: [file]})).fired).toBe(true);
        expect(evaluatePushConditions(conds, facts({messages: [msg]})).fired).toBe(false);
        expect(evaluatePushConditions(conds, facts({pusher: "release-bot"})).fired).toBe(true);
        expect(evaluatePushConditions(conds, facts({files: [file]})).fired).toBe(false);
        expect(evaluatePushConditions(conds, facts({messages: [msg], files: [file], pusher: "release-bot"})).fired).toBe(true);
    });

    test("a false top-level condition blocks every case", () => {
        const other = {branch: "dev"};
        expect(evaluatePushConditions(conds, facts({...other, messages: [msg], files: [file]})).fired).toBe(false);
        expect(evaluatePushConditions(conds, facts({...other, pusher: "release-bot"})).fired).toBe(false);
        expect(evaluatePushConditions(conds, facts({...other, messages: [msg], files: [file], pusher: "release-bot"})).fired).toBe(false);
    });

    test("reason names the first matching entry", () => {
        const v = evaluatePushConditions(conds, facts({pusher: "release-bot"}));
        expect(v.reason).toContain("entry 2");
        expect(v.reason).toContain("pusher release-bot");
    });

    test("fired reason names a matched top-level pusher", () => {
        const v = evaluatePushConditions({branchMatchesAny: ["main"], pusherIsAny: ["release-bot"]}, facts({pusher: "release-bot"}));
        expect(v.fired).toBe(true);
        expect(v.reason).toContain("pusher release-bot");
    });

    test("anyOf fired reason includes the entry and the top-level pusher", () => {
        const v = evaluatePushConditions({
            branchMatchesAny: ["main"], pusherIsAny: ["release-bot"],
            anyOf: [{commitMessageContainsAny: ["nope"]}, {fileChangesMatchAny: ["src/**"]}],
        }, facts({pusher: "release-bot", files: ["src/a.ts"]}));
        expect(v.fired).toBe(true);
        expect(v.reason).toContain("entry 2");
        expect(v.reason).toContain("file changes");
        expect(v.reason).toContain("pusher release-bot");
    });

    test("reason explains a top-level miss", () => {
        const v = evaluatePushConditions(conds, facts({branch: "dev"}));
        expect(v.fired).toBe(false);
        expect(v.reason).toContain("branchMatchesAny");
        expect(v.reason).toContain("dev");
    });

    test("file condition uses dot files", () => {
        const c: OnPushTriggerConditions = {branchMatchesAny: ["main"], anyOf: [{fileChangesMatchAny: [".github/**"], pusherIsAny: ["alice"]}]};
        expect(evaluatePushConditions(c, facts({files: [".github/x.yaml"]})).fired).toBe(true);
    });

    test("without anyOf only top-level conditions apply", () => {
        expect(evaluatePushConditions({branchMatchesAny: ["release/*"], pusherIsAny: ["alice"]}, facts({branch: "release/1"})).fired).toBe(true);
    });

    test("top-level non-branch lists constrain too", () => {
        const c: OnPushTriggerConditions = {branchMatchesAny: ["main"], pusherIsAny: ["alice"]};
        expect(evaluatePushConditions(c, facts()).fired).toBe(true);
        const v = evaluatePushConditions(c, facts({pusher: "bob"}));
        expect(v.fired).toBe(false);
        expect(v.reason).toContain("pusherIsAny");
    });

    test("not-fired reason lists per-entry misses", () => {
        const v = evaluatePushConditions(conds, facts());
        expect(v.fired).toBe(false);
        expect(v.reason).toContain("entry 1");
        expect(v.reason).toContain("entry 2");
    });

    test("empty anyOf entry never fires", () => {
        const v = evaluatePushConditions({branchMatchesAny: ["main"], pusherIsAny: ["alice"], anyOf: [{}]}, facts());
        expect(v.fired).toBe(false);
        expect(v.reason).toContain("entry 1: no conditions");
    });

    test("never fires without a pusher or commit message gate, even if the schema let it through", () => {
        const reason = "no pusher or commit message condition";
        const branchOnly = evaluatePushConditions({branchMatchesAny: ["main"]}, facts());
        expect(branchOnly).toEqual({fired: false, reason});
        const fileOnly = evaluatePushConditions({branchMatchesAny: ["main"], fileChangesMatchAny: ["apps/**"]}, facts({files: [file]}));
        expect(fileOnly).toEqual({fired: false, reason});
        // one ungated entry makes the whole hook ungated when the top level has no gate either
        const partly = evaluatePushConditions({branchMatchesAny: ["main"], anyOf: [
            {pusherIsAny: ["release-bot"]},
            {fileChangesMatchAny: ["apps/**"]},
        ]}, facts({pusher: "release-bot", files: [file]}));
        expect(partly).toEqual({fired: false, reason});
        // a top-level gate covers every entry
        const topGated = evaluatePushConditions({branchMatchesAny: ["main"], pusherIsAny: ["release-bot"], anyOf: [
            {fileChangesMatchAny: ["apps/**"]},
        ]}, facts({pusher: "release-bot", files: [file]}));
        expect(topGated.fired).toBe(true);
    });
});

describe("couldFire", () => {
    test("false when the branch matches no pattern", () => {
        expect(couldFire(conds, "feature/x", "release-bot")).toBe(false);
    });

    test("false when the top-level pusher list excludes the pusher", () => {
        expect(couldFire({branchMatchesAny: ["main"], pusherIsAny: ["release-bot"]}, "main", "alice")).toBe(false);
        expect(couldFire({branchMatchesAny: ["main"], pusherIsAny: ["release-bot"]}, "main", "release-bot")).toBe(true);
    });

    test("false only when every anyOf entry excludes the pusher", () => {
        const onlyBots: OnPushTriggerConditions = {branchMatchesAny: ["main"], anyOf: [{pusherIsAny: ["a"]}, {pusherIsAny: ["b"]}]};
        expect(couldFire(onlyBots, "main", "alice")).toBe(false);
        expect(couldFire(onlyBots, "main", "b")).toBe(true);
        // an entry without a pusher list can still match on message or files
        expect(couldFire(conds, "main", "alice")).toBe(true);
    });

    test("never stricter than evaluatePushConditions", () => {
        for (const pusher of ["alice", "release-bot"]) {
            for (const f of [facts({pusher}), facts({pusher, messages: [msg], files: [file]})]) {
                if (evaluatePushConditions(conds, f).fired) {
                    expect(couldFire(conds, f.branch, f.pusher)).toBe(true);
                }
            }
        }
    });
});
