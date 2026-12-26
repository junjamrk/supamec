// What /statechart shows for OutboundSend.tla, in the words the owner sees.
export const title = "Sending as the owner";

const attempts = (v) => Object.values(v.att).filter((run) => run.at !== "idle");

const stages = {
  firing: "Undo window over, being checked",
  checking: "Being checked before the review",
  reviewing: "With the reviewer",
  rechecking: "Approved, last checks at the source",
  claiming: "About to be claimed",
  claimed: "Claimed, not yet at the source",
  sending: "At the source, no answer yet",
  recording: "The source answered, not yet recorded",
};
const ends = {
  submitted: "Claimed, nobody waiting for the answer",
  confirmed: "Sent",
  refused: "Refused by the source",
  unknown: "Outcome unknown",
  denied: "Taken back or replaced",
  expired: "Expired, off the owner's list",
};

function draft(v, d) {
  const row = v.row[d];
  if (row.state === "none") return v.reading[d] === "no" ? "No draft" : "Being written";
  const runs = attempts(v).filter((run) => run.d === d).map((run) => stages[run.at]);
  if (runs.length) return [...new Set(runs)].sort().join(" and ");
  if (row.state !== "draft") return ends[row.state];
  if (row.level === "silent") return "Silent draft waiting for the sweep to hand it over";
  if (row.level === "ask") return "Waiting for the owner";
  return ["In the 60-second undo window", "Undo window over", "More than 30 minutes old", "More than an hour old"][row.age];
}

const drafts = (v) => Object.keys(v.row).map(Number);

export function state(v) {
  const labels = drafts(v).map((d) => draft(v, d));
  if (v.core === "down") return labels.length === 1 ? `Core stopped (${labels[0].toLowerCase()})` : "Core stopped";
  if (labels.length === 1) return labels[0];
  return Object.fromEntries(labels.map((label, i) => [`Draft ${i + 1}`, label]));
}

const labels = {
  MessageArrives: "a newer message arrives",
  ReaderStarts: "the agent starts a reply",
  ReaderSaves: "the reply is saved",
  PostSaved: "a scheduled post is saved for the owner",
  ClockStarts: "the timer or the sweep picks it up",
  CheckThrows: "a check throws an error",
  OrphanHandedBack: "the sweep hands over a silent draft nobody is working on",
  ReviewerApproves: "the reviewer approves",
  ReviewerRefuses: "the reviewer refuses or fails",
  CountAndCall: "the source is called",
  RecordOutcome: "the answer is recorded",
  OwnerCancels: "the owner cancels",
  OwnerStops: "the owner stops all sending",
  OwnerResumes: "the owner resumes sending",
  OwnerObserves: "the owner turns live sending off",
  OwnerApproves: "the owner approves",
  TimePasses: "time passes",
  Expires: "the five-minute expiry pass runs",
  Crash: "Core stops",
  Restart: "Core starts and settles open sends",
};

export function step(action, from, to) {
  if (action === "PreflightDeclined") {
    const afterAttempt = Object.keys(from.att).some(a => from.att[a].at === "recording" && to.att[a].at === "idle");
    return afterAttempt ? "the writer returns an already attempted draft" : "the writer hands it back before posting";
  }
  if (action === "OwnerSetsLevel") return to.conv.level === "auto" ? "the owner restores the level" : "the owner lowers the level or mutes";
  if (action === "OwnerResends" || action === "SourceAsked") {
    const found = drafts(to).some((d) => from.row[d].state === "unknown" && to.row[d].state === "confirmed");
    return `${action === "OwnerResends" ? "the owner picks resend" : "the sweep asks the source"}, ${found ? "it shows the message" : "it does not show the message"}`;
  }
  if (action === "SourceAnswers") {
    const run = Object.values(to.att).find((now) => now.at === "recording" && !Object.values(from.att).some((was) => was.d === now.d && was.at === "recording"));
    const arrived = drafts(to).some((d) => to.row[d].copies > from.row[d].copies);
    return `${arrived ? "the message arrives" : "the message does not arrive"}, the source says ${run?.told ?? "nothing"}`;
  }
  if (["ClockChecks", "ChecksDone", "RechecksDone", "Claim"].includes(action)) {
    const before = attempts(from).length;
    const claimed = drafts(to).some((d) => from.row[d].state !== "submitted" && to.row[d].state === "submitted");
    return claimed ? "everything still allows it, claimed" : attempts(to).length < before ? "something no longer allows it" : "the checks pass";
  }
  return labels[action];
}
