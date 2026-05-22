// Lightweight e2e: spin up broker, connect two clients, verify A->B delivery
// + history replay + roster. Exits 0 on success.

import { spawn } from "node:child_process";
import { Socket } from "node:net";
import { existsSync, unlinkSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Isolated broker dir so the test never touches a live ~/.claude-channels
// broker (which real agents may be using). The spawned broker inherits these
// env vars; clients connect to the same isolated socket.
const TEST_DIR = join(tmpdir(), `mcp-channels-test-${process.pid}`);
process.env.MCP_CHANNELS_DIR = TEST_DIR;
const SOCK = join(TEST_DIR, "broker.sock");

function clean() {
  try { rmSync(TEST_DIR, { recursive: true, force: true }); } catch {}
}

clean();
mkdirSync(TEST_DIR, { recursive: true });

// Spawn with MCP_CHANNELS_ADMINS so the admin-role assertions work, and with
// MCP_CHANNELS_ARCHIVE_THRESHOLD=5 so the starvation auto-archive assertion
// trips inside a small message budget instead of the production default 200.
const broker = spawn("node", ["dist/broker.js"], {
  stdio: "inherit",
  env: {
    ...process.env,
    MCP_CHANNELS_DIR: TEST_DIR,
    MCP_CHANNELS_ADMINS: "boss",
    MCP_CHANNELS_ARCHIVE_THRESHOLD: "5",
  },
});

async function waitForSocket() {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (existsSync(SOCK)) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("broker socket never appeared");
}

class Client {
  constructor(label) {
    this.label = label;
    this.events = [];
    this.rosterUpdates = [];
    this.subchannelMemberships = [];
    this.pending = new Map();
    this.nextId = 1;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.sock = new Socket();
      this.buf = "";
      this.sock.once("error", reject);
      this.sock.connect(SOCK, () => resolve());
      this.sock.on("data", (chunk) => {
        this.buf += chunk.toString("utf8");
        let i;
        while ((i = this.buf.indexOf("\n")) >= 0) {
          const line = this.buf.slice(0, i).trim();
          this.buf = this.buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.type === "event" || msg.type === "whisper" || msg.type === "subchannel_event") {
            this.events.push(msg);
            console.log(`[${this.label}] ${msg.type}:`, JSON.stringify(msg));
          } else if (msg.type === "roster_update") {
            this.rosterUpdates.push(msg);
            console.log(`[${this.label}] roster_update:`, JSON.stringify(msg));
          } else if (msg.type === "subchannel_membership") {
            this.subchannelMemberships.push(msg);
            console.log(`[${this.label}] subchannel_membership:`, JSON.stringify(msg));
          } else {
            const p = this.pending.get(msg.reqId);
            if (p) {
              this.pending.delete(msg.reqId);
              msg.type === "ok" ? p.resolve(msg.data) : p.reject(new Error(msg.message));
            }
          }
        }
      });
    });
  }
  send(body) {
    const reqId = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(reqId, { resolve, reject });
      this.sock.write(JSON.stringify({ ...body, reqId }) + "\n");
    });
  }
  close() { this.sock.end(); }
}

async function assert(cond, msg) {
  if (!cond) {
    console.error("ASSERTION FAILED:", msg);
    broker.kill();
    process.exit(1);
  }
}

try {
  await waitForSocket();

  const A = new Client("A");
  const B = new Client("B");
  await A.connect();
  await B.connect();

  await A.send({ type: "register", sessionId: "sA", alias: "A", pid: 0, worktree: "/tmp/A" });
  await B.send({ type: "register", sessionId: "sB", alias: "B", pid: 0, worktree: "/tmp/B" });

  const joinA = await A.send({ type: "join", channel: "test" });
  console.log("[A] join result:", JSON.stringify(joinA));
  await assert(joinA.roster.length === 1, "A roster should be 1 after self-join");

  const joinB = await B.send({ type: "join", channel: "test" });
  console.log("[B] join result:", JSON.stringify(joinB));
  await assert(joinB.roster.length === 2, "B roster should be 2 after join");

  const sendRes = await A.send({ type: "send", channel: "test", text: "hello from A" });
  console.log("[A] send result:", JSON.stringify(sendRes));
  await assert(sendRes.delivered === 1, "A should have delivered to 1 peer");

  await new Promise((r) => setTimeout(r, 100));

  await assert(B.events.length === 1, `B should have 1 event, got ${B.events.length}`);
  await assert(B.events[0].from === "A" && B.events[0].text === "hello from A", "B event payload wrong");
  await assert(A.events.length === 0, "A should not echo its own send");

  // History replay on late join
  const C = new Client("C");
  await C.connect();
  await C.send({ type: "register", sessionId: "sC", alias: "C", pid: 0, worktree: "/tmp/C" });
  const joinC = await C.send({ type: "join", channel: "test" });
  await assert(joinC.history.length === 1, `C should see 1 history msg, got ${joinC.history.length}`);
  await assert(joinC.history[0].from === "A", "history entry should be from A");

  // Roster check
  const rosterRes = await A.send({ type: "roster", channel: "test" });
  await assert(rosterRes.roster.length === 3, `roster should be 3, got ${rosterRes.roster.length}`);

  // Leave
  await B.send({ type: "leave", channel: "test" });
  const rosterAfter = await A.send({ type: "roster", channel: "test" });
  await assert(rosterAfter.roster.length === 2, `roster after B leave should be 2, got ${rosterAfter.roster.length}`);

  // Unknown channel error
  try {
    await A.send({ type: "send", channel: "nope", text: "x" });
    await assert(false, "send to unjoined channel should error");
  } catch (e) {
    await assert(/not joined/.test(e.message), `expected 'not joined' error, got: ${e.message}`);
  }

  // set_identity success path
  const setRes = await A.send({ type: "set_identity", alias: "feature-w0" });
  await assert(setRes.alias === "feature-w0" && setRes.previous === "A", "set_identity should return new + previous");
  const rosterAfterRename = await C.send({ type: "roster", channel: "test" });
  const aRow = rosterAfterRename.roster.find((r) => r.sessionId === "sA");
  await assert(aRow?.alias === "feature-w0", `A should now appear as feature-w0, got ${aRow?.alias}`);

  // set_identity collision: C tries to claim A's new alias
  try {
    await C.send({ type: "set_identity", alias: "feature-w0" });
    await assert(false, "set_identity should reject collision");
  } catch (e) {
    await assert(/already in use/.test(e.message), `expected collision error, got: ${e.message}`);
  }

  // join collision: a 4th client D tries to join "test" as "feature-w0"
  const D = new Client("D");
  await D.connect();
  await D.send({ type: "register", sessionId: "sD", alias: "D", pid: 0, worktree: "/tmp/D" });
  try {
    await D.send({ type: "join", channel: "test", alias: "feature-w0" });
    await assert(false, "join with colliding alias should reject");
  } catch (e) {
    await assert(/already in use/.test(e.message), `expected join-collision error, got: ${e.message}`);
  }
  D.close();

  // Whispers — bring B back into the channel so we have a known recipient.
  await B.send({ type: "join", channel: "test" });
  // A (now "feature-w0") whispers B.
  const wRes = await A.send({ type: "whisper", channel: "test", to: "B", text: "secret" });
  await assert(wRes.delivered === 1 && wRes.to === "B", `whisper result wrong: ${JSON.stringify(wRes)}`);
  await new Promise((r) => setTimeout(r, 100));
  const bWhispers = B.events.filter((e) => e.type === "whisper");
  await assert(bWhispers.length === 1, `B should have 1 whisper, got ${bWhispers.length}`);
  await assert(bWhispers[0].from === "feature-w0" && bWhispers[0].text === "secret", "B whisper payload wrong");
  // C (still in channel) should NOT have received it.
  const cWhispers = C.events.filter((e) => e.type === "whisper");
  await assert(cWhispers.length === 0, `C should not have received whisper, got ${cWhispers.length}`);

  // Whisper to non-member: A whispers ghost
  try {
    await A.send({ type: "whisper", channel: "test", to: "ghost", text: "anybody?" });
    await assert(false, "whisper to non-member should error");
  } catch (e) {
    await assert(/no peer "ghost"/.test(e.message), `expected ghost error, got: ${e.message}`);
  }

  // Whisper from non-joined channel
  try {
    await A.send({ type: "whisper", channel: "other", to: "B", text: "x" });
    await assert(false, "whisper from unjoined channel should error");
  } catch (e) {
    await assert(/not joined/.test(e.message), `expected unjoined error, got: ${e.message}`);
  }

  // Whisper to self
  try {
    await A.send({ type: "whisper", channel: "test", to: "feature-w0", text: "x" });
    await assert(false, "whisper to self should error");
  } catch (e) {
    await assert(/self/.test(e.message), `expected self-whisper error, got: ${e.message}`);
  }

  // ---------- seq numbers + paginated history (commit 1) ------------------
  // Send a burst, capture sequence numbers, then paginate. Each send response
  // carries its assigned seq; history endpoint slices on before/after/limit.
  const seqs = [];
  for (let i = 0; i < 8; i++) {
    const r = await A.send({ type: "send", channel: "test", text: `pageable msg ${i}` });
    seqs.push(r.seq);
  }
  await assert(
    seqs.every((s, i) => i === 0 || s === seqs[i - 1] + 1),
    `seq numbers should be monotonic +1, got ${JSON.stringify(seqs)}`,
  );

  // Tail page (no cursor): newest `limit` messages.
  const tailPage = await A.send({ type: "history", channel: "test", limit: 3 });
  await assert(Array.isArray(tailPage.messages), "history response should be { messages, hasMore }");
  await assert(tailPage.messages.length === 3, `tail page should be 3, got ${tailPage.messages.length}`);
  await assert(tailPage.hasMore === true, "hasMore should be true when older messages exist");
  await assert(
    tailPage.messages[tailPage.messages.length - 1].seq === seqs[seqs.length - 1],
    "tail page should end with the most recent seq",
  );

  // Page back: messages with seq < the oldest seq in the previous page.
  const lowest = tailPage.messages[0].seq;
  const beforePage = await A.send({ type: "history", channel: "test", before: lowest, limit: 3 });
  await assert(
    beforePage.messages.length === 3 && beforePage.messages.every((m) => m.seq < lowest),
    `before-page should all have seq < ${lowest}, got ${JSON.stringify(beforePage.messages.map((m) => m.seq))}`,
  );

  // Forward catch-up: messages with seq > some midpoint.
  const midSeq = seqs[3];
  const afterPage = await A.send({ type: "history", channel: "test", after: midSeq });
  await assert(
    afterPage.messages.every((m) => m.seq > midSeq),
    `after-page should all have seq > ${midSeq}`,
  );
  await assert(
    afterPage.messages[0].seq === midSeq + 1,
    `after-page should start at seq=${midSeq + 1}, got ${afterPage.messages[0]?.seq}`,
  );

  // history_n=0 on join: no history dump.
  const E = new Client("E");
  await E.connect();
  await E.send({ type: "register", sessionId: "sE", alias: "E", pid: 0, worktree: "/tmp/E" });
  const joinE = await E.send({ type: "join", channel: "test", history_n: 0 });
  await assert(
    joinE.history.length === 0,
    `history_n=0 should return zero messages, got ${joinE.history.length}`,
  );

  // Default history_n on a busy channel returns the small default (10 here).
  const F = new Client("F");
  await F.connect();
  await F.send({ type: "register", sessionId: "sF", alias: "F", pid: 0, worktree: "/tmp/F" });
  const joinF = await F.send({ type: "join", channel: "test" });
  await assert(
    joinF.history.length <= 10,
    `default join should return <=10 messages, got ${joinF.history.length}`,
  );
  E.close(); F.close();

  // Unknown message type: defensive error response (no hang).
  try {
    await A.send({ type: "totally_unknown_op_xyz", channel: "test" });
    await assert(false, "unknown message type should error, not hang");
  } catch (e) {
    await assert(
      /unknown message type/.test(e.message),
      `expected unknown-type error, got: ${e.message}`,
    );
  }

  // ---------- Watcher (stealth) -------------------------------------------
  // Spawn a watcher client W; A broadcasts; W should receive it and W should
  // NOT appear in the roster.
  const W = new Client("W");
  await W.connect();
  await W.send({ type: "register", sessionId: "sW", alias: "W", pid: 0, worktree: "/tmp/W" });
  const watchJoin = await W.send({ type: "join", channel: "test", watch: true });
  await assert(watchJoin.watch === true, "watcher join should echo watch=true");

  const rosterWithWatcher = await A.send({ type: "roster", channel: "test" });
  const watcherInRoster = rosterWithWatcher.roster.find((r) => r.sessionId === "sW");
  await assert(
    watcherInRoster,
    "observer should appear in roster (observer = visible member with extra whisper visibility)",
  );

  const wEventsBefore = W.events.length;
  await A.send({ type: "send", channel: "test", text: "broadcast for watcher" });
  await new Promise((r) => setTimeout(r, 100));
  const wBroadcasts = W.events.slice(wEventsBefore).filter((e) => e.type === "event");
  await assert(wBroadcasts.length === 1, `watcher should see 1 broadcast, got ${wBroadcasts.length}`);
  await assert(wBroadcasts[0].text === "broadcast for watcher", "watcher broadcast payload wrong");

  // Whisper between A and B; W (watcher) should see it; C (regular member) should NOT.
  const wEventsBeforeWhisper = W.events.length;
  const cEventsBeforeWhisper = C.events.length;
  await A.send({ type: "whisper", channel: "test", to: "B", text: "private to B" });
  await new Promise((r) => setTimeout(r, 100));
  const wObservedWhispers = W.events.slice(wEventsBeforeWhisper).filter((e) => e.type === "whisper");
  await assert(
    wObservedWhispers.length === 1 && wObservedWhispers[0].from === "feature-w0" && wObservedWhispers[0].to === "B",
    `watcher should observe 1 whisper A→B, got ${JSON.stringify(wObservedWhispers)}`,
  );
  const cWhispersOnTheWire = C.events.slice(cEventsBeforeWhisper).filter((e) => e.type === "whisper");
  await assert(cWhispersOnTheWire.length === 0, `C (regular member) should NOT see whisper, got ${cWhispersOnTheWire.length}`);

  // Trigger one membership change while W (watcher) is attached, so W
  // observes a roster_update — proves watchers receive these pushes too.
  const wRosterBefore = W.rosterUpdates.length;
  await C.send({ type: "leave", channel: "test" });
  await new Promise((r) => setTimeout(r, 100));
  await assert(
    W.rosterUpdates.length === wRosterBefore + 1,
    `watcher should observe C's leave; got delta ${W.rosterUpdates.length - wRosterBefore}`,
  );

  // ---------- roster_update fan-out ---------------------------------------
  // A and W (watcher) should have received roster_update events whenever
  // someone joined or left the channel during this test.
  const aJoins = A.rosterUpdates.filter((u) => u.event === "join").map((u) => u.alias);
  const aLeaves = A.rosterUpdates.filter((u) => u.event === "leave").map((u) => u.alias);
  await assert(
    aJoins.includes("B") && aJoins.includes("C"),
    `A should have seen B and C joins, got joins=${JSON.stringify(aJoins)}`,
  );
  await assert(
    aLeaves.includes("B"),
    `A should have seen B's first leave, got leaves=${JSON.stringify(aLeaves)}`,
  );
  // The watcher W (stealth) should also receive roster_update — useful for
  // the chat CLI's god-mode view.
  await assert(
    W.rosterUpdates.length > 0,
    `watcher should receive roster_update events; got ${W.rosterUpdates.length}`,
  );

  // ---------- alias reclaim after disconnect ------------------------------
  // A returning client must be able to reclaim its alias immediately after a
  // disconnect, without waiting out the 30s grace window — the broker evicts
  // the zombie holder on collision.
  const X1 = new Client("X1");
  await X1.connect();
  await X1.send({ type: "register", sessionId: "sX1", alias: "ghost", pid: 0, worktree: "/tmp/X" });
  await X1.send({ type: "join", channel: "reclaim" });
  X1.close(); // simulate terminal-close: socket drops, broker marks zombie
  await new Promise((r) => setTimeout(r, 100));

  const X2 = new Client("X2");
  await X2.connect();
  await X2.send({ type: "register", sessionId: "sX2", alias: "ghost", pid: 0, worktree: "/tmp/X" });
  let reclaimed = false;
  try {
    await X2.send({ type: "join", channel: "reclaim", alias: "ghost" });
    reclaimed = true;
  } catch (e) {
    reclaimed = false;
  }
  await assert(reclaimed, "returning client should reclaim 'ghost' alias immediately after disconnect");
  X2.close();

  // ---------- Subchannels (commit 2) -------------------------------------
  // Use a fresh parent channel "subs" with three members + an admin so the
  // assertions are self-contained.
  const lead = new Client("lead");
  const fe = new Client("fe");
  const be = new Client("be");
  const sec = new Client("sec");
  await lead.connect();
  await fe.connect();
  await be.connect();
  await sec.connect();
  await lead.send({ type: "register", sessionId: "sLead", alias: "lead", pid: 0, worktree: "/tmp/lead" });
  await fe.send({ type: "register", sessionId: "sFe", alias: "fe", pid: 0, worktree: "/tmp/fe" });
  await be.send({ type: "register", sessionId: "sBe", alias: "be", pid: 0, worktree: "/tmp/be" });
  await sec.send({ type: "register", sessionId: "sSec", alias: "sec", pid: 0, worktree: "/tmp/sec" });
  await lead.send({ type: "join", channel: "subs" });
  await fe.send({ type: "join", channel: "subs" });
  await be.send({ type: "join", channel: "subs" });
  await sec.send({ type: "join", channel: "subs" });

  // create with initial members; non-parent-member rejection.
  try {
    await lead.send({ type: "subchannel_create", channel: "subs", name: "team", members: ["fe", "be", "stranger"] });
    await assert(false, "subchannel_create should reject non-parent-members");
  } catch (e) {
    await assert(/not a member of parent channel/.test(e.message), `expected parent-member rejection, got: ${e.message}`);
  }
  const created = await lead.send({ type: "subchannel_create", channel: "subs", name: "team", members: ["fe", "be"] });
  await assert(created.name === "team" && created.creatorAlias === "lead", "create should return subchannel info");
  await assert(created.members.length === 3, `team should have 3 members, got ${created.members.length}`);

  // Happy-path send → audience snapshot, fe + be receive, sec does NOT.
  const subSend = await lead.send({ type: "subchannel_send", channel: "subs", name: "team", text: "DB signoff done" });
  await assert(subSend.delivered === 2 && Array.isArray(subSend.audience) && subSend.audience.length === 3,
    `send should deliver to 2 active peers with 3-alias audience, got ${JSON.stringify(subSend)}`);
  await new Promise((r) => setTimeout(r, 100));
  const feSubEvents = fe.events.filter((e) => e.type === "subchannel_event");
  const beSubEvents = be.events.filter((e) => e.type === "subchannel_event");
  const secSubEvents = sec.events.filter((e) => e.type === "subchannel_event");
  await assert(feSubEvents.length === 1, `fe should have 1 subchannel event, got ${feSubEvents.length}`);
  await assert(beSubEvents.length === 1, `be should have 1 subchannel event, got ${beSubEvents.length}`);
  await assert(secSubEvents.length === 0, `sec (not in subchannel) should have 0, got ${secSubEvents.length}`);
  await assert(
    JSON.stringify(feSubEvents[0].audience.sort()) === JSON.stringify(["be", "fe", "lead"]),
    `audience snapshot wrong: ${JSON.stringify(feSubEvents[0].audience)}`,
  );

  // Non-creator invite/kick rejected.
  try {
    await fe.send({ type: "subchannel_invite", channel: "subs", name: "team", alias: "sec" });
    await assert(false, "non-creator invite should be rejected");
  } catch (e) {
    await assert(/only the creator/.test(e.message), `expected creator-only error, got: ${e.message}`);
  }

  // Creator invites sec; sec receives subsequent sends.
  await lead.send({ type: "subchannel_invite", channel: "subs", name: "team", alias: "sec" });
  await lead.send({ type: "subchannel_send", channel: "subs", name: "team", text: "sec joining now" });
  await new Promise((r) => setTimeout(r, 100));
  await assert(
    sec.events.filter((e) => e.type === "subchannel_event").length === 1,
    `sec should have received 1 send after invite, got ${sec.events.filter((e) => e.type === "subchannel_event").length}`,
  );

  // ---------- Creator-by-alias survives session restart ------------------
  lead.close();
  await new Promise((r) => setTimeout(r, 100));
  const leadAgain = new Client("leadAgain");
  await leadAgain.connect();
  await leadAgain.send({ type: "register", sessionId: "sLead2", alias: "lead", pid: 0, worktree: "/tmp/lead" });
  const leadRejoin = await leadAgain.send({ type: "join", channel: "subs" });
  await assert(
    Array.isArray(leadRejoin.subchannels) && leadRejoin.subchannels.some((s) => s.name === "team"),
    `lead should auto-reattach to 'team' on rejoin; got subchannels=${JSON.stringify(leadRejoin.subchannels?.map((s) => s.name))}`,
  );
  // lead (restored) should still be able to invite — creator-by-alias.
  const sec2InviteAgain = await leadAgain.send({ type: "subchannel_invite", channel: "subs", name: "team", alias: "sec" });
  await assert(sec2InviteAgain.creatorAlias === "lead", "creator persists across session restart");

  // ---------- Member-by-alias auto-rejoin --------------------------------
  // fe disconnects + reconnects under same alias → re-activated in team, sees next send.
  fe.close();
  await new Promise((r) => setTimeout(r, 100));
  const feAgain = new Client("feAgain");
  await feAgain.connect();
  await feAgain.send({ type: "register", sessionId: "sFe2", alias: "fe", pid: 0, worktree: "/tmp/fe" });
  const feRejoin = await feAgain.send({ type: "join", channel: "subs" });
  await assert(
    feRejoin.subchannels?.some((s) => s.name === "team"),
    `fe should auto-reattach to 'team' on rejoin`,
  );
  await leadAgain.send({ type: "subchannel_send", channel: "subs", name: "team", text: "post-fe-rejoin" });
  await new Promise((r) => setTimeout(r, 100));
  const feAgainEvents = feAgain.events.filter((e) => e.type === "subchannel_event");
  await assert(
    feAgainEvents.length === 1 && feAgainEvents[0].text === "post-fe-rejoin",
    `feAgain should receive subsequent send, got ${JSON.stringify(feAgainEvents)}`,
  );

  // ---------- set_identity propagates to subchannel memberAliases --------
  // sec renames to "security-lead" — should remain in team.
  await sec.send({ type: "set_identity", alias: "security-lead" });
  const teamRoster = await leadAgain.send({ type: "subchannel_roster", channel: "subs", name: "team" });
  const renamedFound = teamRoster.members.some((m) => m.alias === "security-lead");
  const oldFound = teamRoster.members.some((m) => m.alias === "sec");
  await assert(renamedFound && !oldFound, `team should reflect rename: ${JSON.stringify(teamRoster.members.map((m) => m.alias))}`);

  // ---------- Kick + cannot-kick-creator --------------------------------
  try {
    await leadAgain.send({ type: "subchannel_kick", channel: "subs", name: "team", alias: "lead" });
    await assert(false, "kicking the creator should be rejected");
  } catch (e) {
    await assert(/cannot kick the creator/.test(e.message), `expected creator-kick rejection, got: ${e.message}`);
  }
  await leadAgain.send({ type: "subchannel_kick", channel: "subs", name: "team", alias: "be" });
  await leadAgain.send({ type: "subchannel_send", channel: "subs", name: "team", text: "after be kicked" });
  await new Promise((r) => setTimeout(r, 100));
  // be should NOT receive the post-kick send.
  const beAllSub = be.events.filter((e) => e.type === "subchannel_event");
  await assert(
    beAllSub.every((e) => e.text !== "after be kicked"),
    `kicked member should not receive subsequent sends; got ${JSON.stringify(beAllSub.map((e) => e.text))}`,
  );

  // ---------- Creator-explicit-leave dissolves --------------------------
  await leadAgain.send({ type: "subchannel_leave", channel: "subs", name: "team" });
  try {
    await leadAgain.send({ type: "subchannel_roster", channel: "subs", name: "team" });
    await assert(false, "dissolved subchannel should be gone");
  } catch (e) {
    await assert(/unknown subchannel/.test(e.message), `expected unknown-subchannel after dissolve, got: ${e.message}`);
  }

  // ---------- Admin role -------------------------------------------------
  // Admin alias is "boss" (set via MCP_CHANNELS_ADMINS at broker spawn).
  const boss = new Client("boss");
  await boss.connect();
  await boss.send({ type: "register", sessionId: "sBoss", alias: "boss", pid: 0, worktree: "/tmp/boss" });
  const bossJoin = await boss.send({ type: "join", channel: "subs" });
  await assert(bossJoin.youAreAdmin === true, `boss should see youAreAdmin=true on join`);
  // RosterEntry.admin reflects admin status.
  const subsRoster = await leadAgain.send({ type: "roster", channel: "subs" });
  const bossRow = subsRoster.roster.find((r) => r.alias === "boss");
  await assert(bossRow?.admin === true, `boss alias should have admin:true on roster, got ${JSON.stringify(bossRow)}`);
  // Re-create team with lead as creator, fe + be as members (NOT boss).
  await leadAgain.send({ type: "subchannel_create", channel: "subs", name: "team2", members: ["fe", "be"] });
  // Boss is not a member; can boss invite without being one? No — admin must
  // be a parent-channel member (which they are), and they need to be... wait
  // actually admin can invite even without being in the subchannel. Let me
  // verify against the spec. Plan says: bypass on creator-check. Sender must
  // still be parent-channel member. Admin is in parent, so OK.
  const bossInvite = await boss.send({ type: "subchannel_invite", channel: "subs", name: "team2", alias: "security-lead" });
  await assert(bossInvite.members.some((m) => m.alias === "security-lead"), `admin invite should succeed; got ${JSON.stringify(bossInvite.members.map((m) => m.alias))}`);
  // Non-admin all:true rejected.
  try {
    await leadAgain.send({ type: "subchannel_list", channel: "subs", all: true });
    await assert(false, "non-admin all:true should be rejected");
  } catch (e) {
    await assert(/admin/.test(e.message), `expected admin-required error, got: ${e.message}`);
  }
  // Admin all:true returns all subchannels under the parent (including ones
  // boss is not a member of).
  const adminList = await boss.send({ type: "subchannel_list", channel: "subs", all: true });
  await assert(
    adminList.active.some((s) => s.name === "team2"),
    `admin list should include all subchannels; got ${JSON.stringify(adminList.active.map((s) => s.name))}`,
  );

  // ---------- Parent observer receives subchannel sends ------------------
  // Spawn a separate observer (watch:true) in parent; it should receive
  // subchannel sends even though it's not a member of the subchannel.
  const observer = new Client("observer");
  await observer.connect();
  await observer.send({ type: "register", sessionId: "sObs", alias: "observer", pid: 0, worktree: "/tmp/obs" });
  await observer.send({ type: "join", channel: "subs", watch: true });
  const beforeObs = observer.events.filter((e) => e.type === "subchannel_event").length;
  await leadAgain.send({ type: "subchannel_send", channel: "subs", name: "team2", text: "for observer" });
  await new Promise((r) => setTimeout(r, 100));
  const afterObs = observer.events.filter((e) => e.type === "subchannel_event").length;
  await assert(
    afterObs - beforeObs === 1,
    `parent observer should receive subchannel send; got delta=${afterObs - beforeObs}`,
  );

  // ---------- Archive lifecycle (commit 3) -------------------------------

  // Set up a fresh parent "arch" with two subchannels and two members.
  const M1 = new Client("M1");
  const M2 = new Client("M2");
  await M1.connect();
  await M2.connect();
  await M1.send({ type: "register", sessionId: "sM1", alias: "m1", pid: 0, worktree: "/tmp/m1" });
  await M2.send({ type: "register", sessionId: "sM2", alias: "m2", pid: 0, worktree: "/tmp/m2" });
  await M1.send({ type: "join", channel: "arch" });
  await M2.send({ type: "join", channel: "arch" });
  await M1.send({ type: "subchannel_create", channel: "arch", name: "stable", members: ["m2"] });
  await M1.send({ type: "subchannel_create", channel: "arch", name: "busy", members: ["m2"] });

  // Starvation: send >5 messages in `busy` while `stable` stays idle. Because
  // ARCHIVE_STARVATION_THRESHOLD=5, stable should auto-archive.
  for (let i = 0; i < 7; i++) {
    await M1.send({ type: "subchannel_send", channel: "arch", name: "busy", text: `tick ${i}` });
  }
  const listAfterBurst = await M1.send({ type: "subchannel_list", channel: "arch" });
  const stableEntry = listAfterBurst.archived.find((s) => s.name === "stable");
  await assert(
    stableEntry,
    `stable should have auto-archived after starvation; active=${JSON.stringify(listAfterBurst.active.map((s) => s.name))} archived=${JSON.stringify(listAfterBurst.archived.map((s) => s.name))}`,
  );
  await assert(
    listAfterBurst.active.some((s) => s.name === "busy"),
    `busy should still be active`,
  );

  // Sends on archived subchannel rejected.
  try {
    await M1.send({ type: "subchannel_send", channel: "arch", name: "stable", text: "should fail" });
    await assert(false, "send to archived subchannel should error");
  } catch (e) {
    await assert(/archived/.test(e.message), `expected archived error, got: ${e.message}`);
  }

  // History still readable.
  const stableHist = await M1.send({ type: "subchannel_history", channel: "arch", name: "stable" });
  await assert(Array.isArray(stableHist.messages), `archived subchannel history should still work`);

  // Unarchive resets starvation reference (no immediate re-archive).
  await M1.send({ type: "subchannel_unarchive", channel: "arch", name: "stable" });
  await M1.send({ type: "subchannel_send", channel: "arch", name: "stable", text: "back online" });
  const listAfterUnarchive = await M1.send({ type: "subchannel_list", channel: "arch" });
  await assert(
    listAfterUnarchive.active.some((s) => s.name === "stable"),
    `unarchive should move stable back to active; active=${JSON.stringify(listAfterUnarchive.active.map((s) => s.name))}`,
  );

  // No-activity guard: with no messages anywhere, no auto-archive triggers.
  // We just verify: archive the channel manually, confirm rejected ops.
  await M1.send({ type: "channel_archive", channel: "arch" });
  try {
    await M1.send({ type: "send", channel: "arch", text: "post-archive" });
    await assert(false, "send to archived channel should error");
  } catch (e) {
    await assert(/archived/.test(e.message), `expected archived error, got: ${e.message}`);
  }

  // History on archived channel still works.
  const archHist = await M1.send({ type: "history", channel: "arch" });
  await assert(Array.isArray(archHist.messages), `archived channel history should still work`);

  // Join on archived rejected.
  const M3 = new Client("M3");
  await M3.connect();
  await M3.send({ type: "register", sessionId: "sM3", alias: "m3", pid: 0, worktree: "/tmp/m3" });
  try {
    await M3.send({ type: "join", channel: "arch" });
    await assert(false, "join on archived channel should error");
  } catch (e) {
    await assert(/archived/.test(e.message), `expected archived-join error, got: ${e.message}`);
  }
  M3.close();

  // Unarchive: anyone can. Verify M3 can join after.
  await M1.send({ type: "channel_unarchive", channel: "arch" });
  const M4 = new Client("M4");
  await M4.connect();
  await M4.send({ type: "register", sessionId: "sM4", alias: "m4", pid: 0, worktree: "/tmp/m4" });
  const joinM4 = await M4.send({ type: "join", channel: "arch" });
  await assert(joinM4.channel === "arch", `should join after unarchive`);
  M4.close();

  // channel_directory excludes archived by default.
  await M1.send({ type: "channel_archive", channel: "arch" });
  const dirDefault = await M1.send({ type: "channel_directory" });
  await assert(
    !dirDefault.channels.some((c) => c.name === "arch"),
    `archived 'arch' should NOT appear in default directory`,
  );
  // With include_archived: true, archived ones come back.
  const dirAll = await M1.send({ type: "channel_directory", include_archived: true });
  const archEntry = dirAll.channels.find((c) => c.name === "arch");
  await assert(
    archEntry?.archived === true,
    `arch should appear in include_archived directory with archived:true`,
  );

  M1.close(); M2.close();

  // Cleanup commit-2 clients.
  observer.close();
  boss.close();
  leadAgain.close();
  feAgain.close();
  sec.close();
  be.close();

  W.close();
  A.close(); B.close(); C.close();
  await new Promise((r) => setTimeout(r, 200));
  broker.kill();
  clean();
  console.log("\nALL E2E CHECKS PASSED");
  process.exit(0);
} catch (err) {
  console.error("E2E FAILED:", err);
  broker.kill();
  clean();
  process.exit(1);
}
